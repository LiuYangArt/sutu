# Free Transform / Warp 模式性能优化方案（Handoff 文档）

> 日期：2026-07-10
> 状态：待实施
> 适用对象：可交给独立 session 的实施模型（codex 等）直接执行。所有修改点均给出精确文件与行为约束，禁止自由发挥架构。

---

## 1. 背景与现状架构

Free Transform 工具（含 Warp 模式）当前实现分布：

| 职责 | 文件 |
| --- | --- |
| Warp 状态模型 + 曲面数学（Coons patch + soft 残差场） | `src/components/Canvas/warpSurface.ts` |
| Warp 网格细分（顶点网格 → 每 cell 2 三角形） | `src/components/Canvas/warpMesh.ts` |
| CPU 软件光栅化（fallback + CPU commit） | `src/components/Canvas/warpRasterizer.ts` |
| GPU 参数构建（逐三角形仿射矩阵 cell） | `src/components/Canvas/transformGpuBridge.ts` |
| GPU 逐 tile 渲染 transform preview | `src/gpu/layers/GpuCanvasRenderer.ts` + `src/gpu/layers/gpuCanvasRendererTransform.ts` |
| Transform 采样 shader | `src/gpu/shaders/tileTransformComposite.wgsl` |
| 预览控制器（RAF 调度 GPU preview） | `src/components/Canvas/freeTransform/useFreeTransformPreviewController.ts` |
| 会话/提交/历史 | `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`、`useFreeTransformHistoryController.ts` |
| GPU commit + readback | `src/components/Canvas/canvasRuntime/useCanvasGpuTransformPipeline.ts` |

### 每帧数据流（Warp 拖拽期间，GPU 路径）

1. pointer move → `useFreeTransformTool.ts` 更新 `WarpState`
2. `scheduleGpuPreview`（`useFreeTransformPreviewController.ts:511-560`）合并到一个 RAF
3. `buildWarpGpuTransformParams`（`transformGpuBridge.ts:456-585`）：估算边界曲率 → 决定细分数（preview 最多约 28）→ `buildWarpMesh` → 每三角形解 destination→source 仿射矩阵 → 输出 `cells[]`（最多约 28×28×2 ≈ 1568 个）
4. `renderLayerStackFrameWithTransformPreview` → `bucketTransformCellsByTiles` 按 tile 分桶 → 对每个相交 tile 调 `renderTransformCompositePass`

### 关键事实（已核实）

- **GPU 路径每个 cell 一个独立 render pass**：`gpuCanvasRendererTransform.ts:337-390` 的 `renderCell` 为每个 cell 创建 bind group、开一个 render pass、`draw(3)`。
- **相邻 cell 之间做整 tile 的 `copyTextureToTexture` ping**：`gpuCanvasRendererTransform.ts:398-405, 407-415`。一个 tile 上有 N 个 cell 就有 N 个 pass + 约 N 次整 tile 拷贝。
- CPU 光栅化器 `renderWarpTransformedImage`（`warpRasterizer.ts:412-499`）每次调用整幅 `ImageData` 复制分配（`:424-434`），逐三角形包围盒逐像素重心测试，每像素分配 `point` 对象并调用 `toBarycentric`。
- CPU fallback 预览**无 RAF 节流**：`useFreeTransformHistoryController.ts:94-105`，GPU 不可用时每个 pointer move 同步跑整幅软件光栅化。
- 网格每帧重建：`buildWarpMesh` 在 GPU 参数构建与 CPU 光栅化里都是每次调用重建；commit 时 image 与 selection mask 各建一次（`warpRasterizer.ts:436` 与 `:509`）。

---

## 2. 性能问题清单（按优先级）

| ID | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| P0-A | GPU：每 cell 一个 render pass + cell 间整 tile copy ping | `gpuCanvasRendererTransform.ts:314-430` | 高曲率 warp 时单帧可达上千个 pass 和数百次 tile 拷贝，驱动开销 + 带宽是当前 warp 预览的主要 GPU 成本 |
| P0-B | GPU：每 cell 每帧 `createBindGroup` + 逐条 `writeTransformUniform` | `gpuCanvasRendererTransform.ts:342-371`、`GpuCanvasRenderer.ts:956-965` | 每帧数千次 JS→GPU 小对象创建与小段 buffer 写入 |
| P1-C | CPU fallback：pointer move 同步整幅光栅化，无节流 | `useFreeTransformHistoryController.ts:94-105` | 无 WebGPU 设备上 warp 拖拽严重卡顿 |
| P1-D | CPU 光栅化：整幅 buffer 每帧新分配 + 每像素对象分配 | `warpRasterizer.ts:424-434, 460-469`（mask 同理 `:508, 525-534`） | GC 压力、大画布内存带宽浪费 |
| P2-E | 网格与曲率每帧重建（含 commit 时 image/mask 重复建网） | `transformGpuBridge.ts:460-478`、`warpRasterizer.ts:436, 509` | 每帧 29² 顶点 × Coons + soft 残差评估；量级不大但在主线程 |
| P2-F | 细分数按全局曲率一刀切 | `resolveWarpPreviewSubdivisions`（`transformGpuBridge.ts:369-397`） | 平坦区域也用高细分，cell 数量放大 P0-A/B |

---

## 3. 实施任务

按顺序实施。每个 Task 自包含，含验收标准。**每完成一个 Task 必须跑 `pnpm check:all` 并保持全绿。**

### Task 1（P0）：GPU 单 pass 批量绘制 warp cells

**目标**：把每 tile「N 个 render pass + N 次 copy ping」压缩为「≤2 个 render pass、0 次 cell 间 copy」。

**现状原因分析**：ping 拷贝存在是为了让后一个 cell 的 shader 能读到前面 cell 已写入的目标（source-over 时 `baseSourceView` 需要最新目标内容，WebGPU 不允许同 pass 内采样目标纹理）。但 warp 网格 cell 在 dest 空间**几乎不重叠**（仅极端折叠时重叠），逐 cell 串行读回目标是为了正确性兜底，代价极大。

**方案**：两段式渲染，去除 cell 间依赖：

1. 新增一个 tile 尺寸的中间纹理 pass（可复用现有 `transformCellPingTexture`）：
   - Pass 1「cell 累积」：`clear` 为透明，把该 tile 的所有 cell 用**同一个 render pass** 依次 `draw(3)`（同 pipeline，dynamic uniform offset 切换），shader 只输出变换后的源像素（不读 base），colorAttachment 用标准 premultiplied source-over 硬件 blend（`src=one, dst=one-minus-src-alpha`）。cell 不重叠时结果与串行等价；重叠（折叠）时为 blend 顺序差异，视觉可接受（见风险）。
   - Pass 2「与 base 合成」：一次 pass 把 Pass 1 结果 source-over 到 `activePreviewTexture`（base 内容已由现有 `copyTextureToTexture` 预填充，`GpuCanvasRenderer.ts:940-944` 保留不动）。
2. shader 改动（`tileTransformComposite.wgsl`）：拆出/增加一个「不读 baseTexture、只输出 warp 采样结果」的 fragment 入口或 uniform 开关（推荐加 uniform flag `outputMode: sample-only`，避免新 pipeline 数量翻倍；若 blend state 不同则需要第二个 pipeline —— blend state 是 pipeline 属性，**必须**为 Pass 1 创建带硬件 blend 的新 pipeline，Pass 2 可复用现有逻辑或同 pipeline）。
3. `renderTransformCompositePass`（`gpuCanvasRendererTransform.ts:261+`）重写内部循环：
   - 保留 `cellRenderQueue` 的视口裁剪逻辑（`resolveTransformCellDrawRegion`）。
   - Pass 1 内每个 cell 仍 `setViewport/setScissorRect` + `setBindGroup(0, bindGroup, [offset])` + `draw(3)`；**bind group 只创建一次**（绑定资源不再随 cell 变化，因为不再读 target ping）。
   - 删除 cell 间的 `copyTextureToTexture` 调用。
4. 保持函数签名与返回值语义不变（返回是否渲染了任何 cell），`GpuCanvasRenderer.ts` 三个调用点（`:945`、`:1258`、`:1307`）不需要改参数。
5. 单三角形/单 cell 情况（projective 模式 `cells.length===1`）走原有直接路径即可（可判断 cell 数 ==1 时跳过两段式，直接现有单 pass 行为），确保非 warp 模式零回归。

**验收标准**：
- Warp 拖拽时 per-frame render pass 数量：单 tile 从 O(cells) 降到 ≤2（加日志/计数断言验证后移除）。
- 现有测试全绿：`pnpm check:all`；重点回归 `src/gpu/layers/GpuCanvasRenderer.transform.test.ts` 及 free-transform 相关测试。
- 视觉验证：warp 大幅弯曲、跨多 tile、带选区 mask 三种场景预览结果与改动前一致（正常非折叠网格应逐像素一致或仅 1LSB 差异）。

**风险**：网格自折叠（cell 重叠）时 blend 顺序不再严格串行。可接受——预览阶段视觉差异极小；若要保守，可检测 cell 重叠（相邻 dest 三角形有向面积符号翻转）时回退旧串行路径，检测函数放在 `transformGpuBridge.ts` 构建 cells 时标记 `hasFoldedCells: boolean` 传入 params。

### Task 2（P0）：uniform 批量写入

**目标**：消除每 cell 一次 `device.queue.writeBuffer` 的小写入。

**方案**：`renderTransformCompositePass` 在进入 pass 前，把该 tile 全部 cell 的 uniform 数据先写入一个 CPU 端 `ArrayBuffer` 暂存（每 cell `TRANSFORM_UNIFORM_BYTES` 对齐段），然后**一次** `writeBuffer` 提交。改造 `writeTransformUniforms` 回调接口：由「写一条返回 offset」改为「先 `reserveTransformUniformRange(count)` 拿到基础 offset，逐条填 CPU staging，最后一次 flush」。实现放在 `GpuCanvasRenderer.ts` 现有 `nextTransformUniformOffset`/`writeTransformUniform` 附近，保持容量扩展逻辑（`ensureTransformUniformBufferCapacity`）不变。

**验收标准**：功能等价（测试全绿），warp 拖拽帧内 `writeBuffer` 调用次数 = 每 tile 1 次（可临时计数验证）。

### Task 3（P1）：CPU fallback 预览节流 + 只光栅化脏区

**目标**：无 WebGPU 时 warp 拖拽不阻塞输入。

**方案**：
1. 在 `useFreeTransformHistoryController.ts:94-105`（及 `useFreeTransformPreviewController.ts` 的 `applyPreview` CPU 分支）为 CPU 预览加与 `scheduleGpuPreview`（`useFreeTransformPreviewController.ts:511-560`）相同的 RAF 合并模式：新增 `scheduleCpuPreview(session)`，只保留最新 pending session，RAF 回调里执行 `applyPreviewCpu`。commit/cancel 时 flush 或取消 pending。
2. `renderWarpTransformedImage` 增加可选 `dirtyRect` 参数：由调用方计算（源 bounds ∪ mesh dest bounds，参照 `transformGpuBridge.ts:488-501` 的 dirtyRect 逻辑，可抽公共函数），三角形循环的像素范围与 base 复制范围都 clamp 到 dirtyRect。preview 时输出 buffer 之外区域直接复用上一帧结果（见 Task 4 的 buffer 复用）。

**验收标准**：强制 CPU 路径（禁用 WebGPU 或用现有 fallback 开关）下 warp 拖拽，每帧最多一次光栅化；4096×4096 画布小范围 warp 拖拽可交互（单次预览光栅化耗时下降与脏区面积成正比）。

### Task 4（P1）：CPU 光栅化器微优化

在 `warpRasterizer.ts` 内，行为不变的前提下：

1. **buffer 复用**：`renderWarpTransformedImage` / `transformSelectionMaskWarp` 增加可选 `reusableOutput?: ImageData` 参数；尺寸匹配时用 `output.data.set(baseImage.data)`（或脏区行段复制）代替 `new ImageData(new Uint8ClampedArray(...))`。调用方（`useFreeTransformPreviewController.ts` 的 `applyPreviewCpu`）在 session 期间持有并复用。
2. **消除每像素对象分配**：内层循环（`:460-469`、`:525-534`）不再构造 `{x,y}` 与调用返回对象的 `toBarycentric`。改为标准增量边函数（edge function）光栅化：对每个三角形预计算三条边的 `A,B,C` 系数与重心归一化因子，x 步进时增量更新，y 换行时增量更新。`sampleTrianglePixel` 的重心入参改为传三个标量（或复用一个 scratch 数组）。
3. `sampleTrianglePixel`（`:264-361`）中 4 个 AA 子采样点仅在「边缘像素」执行（若现状已如此则确认并保留；若对所有像素执行，加内部像素快速路径：三条边函数值都离边界 > 1px 时单次采样）。

**验收标准**：`pnpm check:all` 全绿；现有 warpRasterizer 单测（如有 golden 输出对比）逐像素一致；手工 profile（Chrome DevTools）确认内层循环无 minor GC 峰值。

### Task 5（P2）：commit 阶段网格/评估复用

- `useFreeTransformSessionController.ts` CPU commit 路径中 image（`renderWarpTransformedImage`）与 mask（`transformSelectionMaskWarp`）使用相同 `warp+bounds+subdivisions` 时共享一次 `buildWarpMesh` 结果：给两个函数增加可选 `precomputedMesh?: WarpMesh` 参数。
- `buildWarpGpuTransformParams` 中 `estimateWarpBoundaryCurvaturePx` 与细分数结果在同一次拖拽手势内、`warp` 未变时可缓存（用调用方传入的 session revision 判断；若实现成本高可跳过，收益小）。

**验收标准**：commit 结果逐像素不变；commit 耗时在大网格下可测下降。

### Task 6（P2，可选，需单独评估后再做）：自适应细分

按边界曲率非均匀细分（曲率高的行/列加密，平坦区域粗网格），降低 cell 总数。**本 Task 影响视觉结果，不在本轮默认范围内**，仅当 Task 1/2 完成后 profiling 仍显示 cell 数量是瓶颈时再立项，需先写独立设计文档。

---

## 4. 测量与验证方法（每个 Task 通用）

1. **基准采集（改动前先做一次）**：
   - GPU 路径：在 `renderLayerStackFrame` transform 分支临时加计数（render pass 数、copyTextureToTexture 次数、writeBuffer 次数、`performance.now()` 帧耗时），用 2048×2048 文档、全画布选区、拖 warp 角点高曲率场景记录 30 帧均值。测完删除临时日志或改为 debug flag。
   - CPU 路径：禁用 WebGPU 后同场景记录 `applyPreviewCpu` 单次耗时。
   - 参考已有先例：仓库近期为 move selection tool 加过 perf tracking（commit `5312d8c6`），计量方式对齐它。
2. **回归测试**：`pnpm check:all` 必须全绿；free-transform 相关测试文件（`GpuCanvasRenderer.transform.test.ts`、`freeTransform/` 下测试、`warpRasterizer` 测试）重点确认。
3. **手工视觉验收清单**（`pnpm dev`）：
   - Warp 模式：拖 4 个角点 + 边中点，高曲率弯折，预览流畅且无撕裂/漏块（tile 边界处重点看）。
   - 带非矩形选区的 warp（selection mask 参与）。
   - 跨 undo/redo（历史控制器走 `applySnapshot` 路径）。
   - commit 后画面与预览一致；再 undo 恢复正确。
   - 非 warp 的 projective free transform 无回归。
4. **入口链路回归**：本改动不触碰输入链路，但 PR 仍按 AGENTS.md 附 CI 必跑集合结果。

## 5. 明确不做的事

- 不改 `WarpState` 数据结构与 warp 数学结果（Task 6 除外，且默认不做）。
- 不改 commit readback 机制（已是 async + 脏 tile 范围，无需动）。
- 不新增 GPU→CPU readback。
- 不动输入链路（UnifiedSessionRouterV3 / Gate）。
