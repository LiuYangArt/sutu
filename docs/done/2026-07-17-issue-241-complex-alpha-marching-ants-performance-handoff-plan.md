# Issue #241：复杂 Alpha 选区蚂蚁线性能优化 — Handoff 实施计划

> 状态：实施完成，等待提交；自动化与基准已通过，内置浏览器验收结果见第 16 节
> 日期：2026-07-17
> 最近审查：2026-07-18（基于 `HEAD=d0eba71` 与当前工作区）
> Issue：[LiuYangArt/sutu#241](https://github.com/LiuYangArt/sutu/issues/241)
> 前置实现：[Issue #122 Handoff 计划](./2026-07-17-issue-122-layer-alpha-selection-handoff-plan.md)
> 实施方式：本文是自包含 handoff 计划。后续 Agent 必须接续并保留当前未提交改动，不得 reset/覆盖用户工作；不得把显示近似写回真实选区 mask。

## 0. 2026-07-18 Handoff 检查点

### 0.1 当前工作区与结论

- #241 已有大规模未提交实现：23 个已跟踪文件被修改，另有 LOD、诊断、fixture 和测试等未跟踪文件；尚无 #241 实现提交。下一位 Agent 应先运行 `git status --short` 和 `git diff --check`，在当前分支原地继续，不创建或切换分支。
- 总体方案成立：exact `selectionMask` 与 display-only outline 分离、两阶段 Worker、稀疏 GPU readback、多档 LOD、15 FPS 和 `Path2D` 缓存均已开始落地。
- 当前不是“继续调参数”的阶段。类型检查和核心 LOD 测试仍失败，且 Phase B 卸载取消存在生命周期缺口；应先按 0.3 的顺序完成正确性收口。
- 2026-07-18 审查仅做了只读评估和测试，没有修改现有实现代码。

### 0.2 阶段完成快照

| 阶段 | 当前状态 | 已有实现/证据 | 继续工作 |
| --- | --- | --- | --- |
| Phase 0 基准与诊断 | 部分完成 | 新增内存诊断、4096 fixture 和 benchmark 测试草稿 | 修复测试路由/类型；实际生成 artifact；补 DPR、缩放、draw p50/p95 |
| Phase 1 低风险优化 | 大部分完成 | 单次 mask 分析、bounds/threshold、稀疏 allocated-tile readback、128/129 测试 | 恢复绿灯；确认 `chunkSize` 参数语义或移除无效参数；证明逐字节等价 |
| Phase 2 语义解耦 | 大部分完成 | mask-origin 允许空 `selectionPath`；move/transform/history 已迁移一部分；新增 mask-origin 测试 | 审计所有生产消费者；补极简 display LOD 不影响真实操作的逐像素测试 |
| Phase 3 两阶段 Worker 与 LOD | 大部分完成但不可运行 | mask-ready/outline-ready、三档预算、迟滞和 stale guard 已写 | 修复 LOD 调用错误；补 unmount/document-close 取消；复核 history 单写 |
| Phase 4 动画与绘制 | 主体已写 | 15 FPS gate、真实时间相位、本地状态、`Path2D` 缓存；动画聚焦测试通过 | 补 60/120Hz 相位速度、skysphere 和真实 draw p95 验证 |
| Phase 5 验收与文档 | 未完成 | 无可用 `artifacts/issue-241/` 结果 | 完成自动化、内置浏览器视觉验收、feature 文档并迁入 `docs/done/` |

### 0.3 当前阻断项与续作顺序

按以下顺序处理；前四项完成并通过窄测试前，不开始 LOD 视觉调参：

1. **修复 LOD 构建阻断。** `src/utils/marchingAntsLod.ts` 当前导入 `forEachBinaryMaskContour`，但 `generateLod()` 调用未导入的 `traceBinaryMaskToPaths`，导致运行时 `ReferenceError`，同时触发 unused import 和隐式 `any`。决定使用 streaming seam 还是数组返回 seam 后，只保留一种一致实现；复杂输入优先 streaming，避免先持有全部 raw contours。
2. **修复 TypeScript/测试路由。** `src/gpu/layers/gpuCanvasRendererReadback.test.ts` 修改只读 `GPUBuffer.mapState`，且 mock 返回类型不兼容；`src/utils/__tests__/marchingAntsPerf.test.ts` 使用 `node:fs/os/path` 和 `process`，但当前被 DOM 项目/浏览器 tsconfig 收集。应把 benchmark 明确路由到 `unit-node` 或移到独立脚本，而不是扩大浏览器生产类型。
3. **补齐 Phase B 生命周期。** `useLayerAlphaSelection` 在 Phase A promise 返回后会清空 `inFlightRef`；若随后组件卸载，cleanup 可能无法 terminate/失效仍在运行的 outline Phase B，而 store continuation 仅检查 build id 与 mask 引用。必须让 unmount/document close 取消或使 Phase B revision 失效，并补回归测试。
4. **去除 free-transform 预览的无预算追踪。** `freeTransformSessionUtils.resolveSelectionPreviewPaths()` 对变换后的 exact mask 调用 `traceMaskToPaths()`；复杂选区会在预览热路径重新产生完整轮廓。真实变换继续使用 exact mask，但预览应优先变换已有 display LOD，或走同一个 budgeted outline seam；不得把 display LOD 用于像素结果。
5. **明确 display-only 失败处理。** `selectionMaskOperations.ts` 当前用 `outlineReady.catch(() => undefined)` 标记 rejection handled。不要静默吞掉失败；由拥有 request/revision/尺寸上下文的上层显式记录，同时避免产生 unhandled rejection。
6. **记录或执行模块设计审查。** `src/stores/selection.ts` 已约 1016 行，并新增 outline 调度、两阶段 continuation 和性能诊断。按项目规则必须记录 >1000 行设计审查结论；优先考虑提取 display outline coordinator seam，避免 store 同时承担 selection 真值、Worker 生命周期和诊断。
7. **绿灯后再做性能/质量优化。** 先生成 baseline/after artifact，再决定是否把 brush-tip 已验证的轮廓重要度和质量门槛移植到 TS display-outline 模块。

### 0.4 已观察到的验证结果

2026-07-18 在 macOS/mac mini 当前工作区执行：

```bash
pnpm verify:quick
```

结果：失败于 `tsc --noEmit`。主要错误为 `marchingAntsLod.ts` 未定义调用、GPU readback 测试 mock 类型，以及 benchmark 测试缺少 Node 类型/路由。

```bash
pnpm exec vitest run \
  src/utils/__tests__/marchingAntsLod.test.ts \
  src/components/Canvas/__tests__/SelectionOverlay.animation.test.tsx \
  src/stores/__tests__/selection.maskOrigin.test.ts \
  src/gpu/layers/gpuCanvasRendererReadback.test.ts
```

结果：30/36 通过；6 个 LOD 测试均因 `traceBinaryMaskToPaths is not defined` 失败。其余三个测试文件通过。

另一组 layer-alpha/transform/overlay/GPU 聚焦测试为 74/82 通过；7 个 layer-alpha 用例和 1 个 transform 预览用例受同一 LOD 错误连带失败。修复后必须先复跑这些窄测试，再按第 11 节进入最高必要验证层级。

### 0.5 与画笔 tip 轮廓生成的复用判断

选区蚂蚁线和 ABR 画笔 tip cursor 的共同主链路是：

```text
Alpha/灰度 -> 固定阈值二值化 -> 轮廓提取 -> 简化/过滤 -> 复杂度预算 -> 多级 LOD
```

现有参考实现位于：

- `src-tauri/src/abr/cursor.rs`：Marching Squares、RDP、轮廓面积/重要度、确定性排序、质量签名；
- `src-tauri/src/abr/cursor/lod_generation.rs`：预算驱动的迭代简化、轮廓裁减和多级 LOD。

复用策略：**复用设计、指标、fixture 思路和测试断言，暂不跨 Rust/TypeScript 直接共享代码。** brush tip 是离线导入、输出归一化 SVG，并允许极端情况下使用 bbox/ellipse 兜底；选区 outline 是文档坐标下的异步显示缓存，必须稳定保留主要外轮廓与孔洞位置，不能用 bbox/ellipse 冒充真实边界。可优先借鉴：轮廓重要度、逐级提高容差、确定性排序和质量门槛；选区质量门槛还应覆盖屏幕误差、孔洞/拓扑稳定性和 LOD 切换跳变。

> 接手阅读说明：以下第 1–15 节保留原始目标、设计约束和验收契约。其中第 2 节描述的是实施前基线；当前工作区事实、完成度和执行优先级以第 0 节为准。

## 1. 目标与已对齐结论

优化 Ctrl/Cmd 点击图层缩略图载入 Alpha 选区后的两类性能问题：

1. 点击后生成选区与第一帧蚂蚁线时偶发短暂卡顿；
2. 复杂纹理、碎岛、孔洞和软边产生大量轮廓后，蚂蚁线动画及画布缩放/平移变慢。

产品语义锁定如下：

- `selectionMask` 是真实选区，必须逐像素保留图层原始 0–255 Alpha 权重；绘画、填充、移动、变换和历史恢复都不得使用简化轮廓代替它。
- 蚂蚁线只是显示近似。对齐 Photoshop 的可见行为：只为超过 50% 选中度的区域生成边界。Sutu 采用明确常量 `alpha > 128`；Alpha 0–128 不进入预览轮廓，但仍完整保留在真实 mask 中。
- 不允许为满足复杂度预算而动态提高 Alpha 阈值。性能降级只能来自空间 LOD、轮廓简化、屏幕亚像素岛/孔洞过滤和总点数预算。
- 蚂蚁线动画目标为 15 FPS；画布交互优先于虚线相位连续性。
- 缩放时允许切换显示 LOD；轮廓主要形状和位置应保持稳定，目标屏幕误差不超过约 1 px。

## 2. 关键现状与判断

### 2.1 阈值语义已经存在，但没有形成独立显示契约

`src/utils/selectionAlgorithms.ts::traceMaskToPaths()` 当前已经用 `alpha > 128` 判断轮廓像素。因此本任务不是简单再加一次阈值。

Photoshop 参考图说明“软 Alpha 不全部显示为蚂蚁线”这一产品语义是正确的；当前性能问题仍然存在，是因为高于阈值的纹理本身可能包含大量碎岛和边界点，而且当前生成、传输、绘制都缺少复杂度预算。

实施时应抽出唯一常量，例如：

```ts
export const MARCHING_ANTS_ALPHA_THRESHOLD = 128;
```

测试明确锁定：128 不显示，129 显示；真实 mask 两者均保留。

### 2.2 首次点击链路存在多段整图成本

当前 GPU 路径：

```text
Ctrl/Cmd + thumbnail
  -> useLayerAlphaSelection
  -> readbackLayerExport（整张文档 RGBA，逐 tile readback）
  -> transfer 到 selectionFeather.worker
  -> normalizeLayerAlphaMask（整图扫描）
  -> deriveBounds（第二次整图扫描）
  -> traceMaskToPaths（第三次整图扫描 + Moore contour）
  -> 大型 SelectionPoint[][] 回主线程
  -> Zustand commit
  -> SelectionOverlay 首帧构造 canvas path 并双 stroke
```

直接证据：

- `src/components/Canvas/canvasRuntime/useLayerAlphaSelection.ts` 调用 `readbackLayerExport({ chunkSize: 2048 })`；
- `src/gpu/layers/gpuCanvasRendererReadback.ts::readbackLayerExport()` 先分配全画布 RGBA，再遍历覆盖整张文档的 tile；缺失 tile 也按透明纹理执行读回；
- `src/workers/selectionFeather.worker.ts::runOperation()` 对结果分别 normalize、derive bounds、trace；
- Worker 返回的 `path` 是结构化克隆，碎轮廓越多，返回主线程和 Zustand 提交越重。

### 2.3 动画当前按屏幕刷新率全局更新

`src/components/Canvas/SelectionOverlay.tsx` 每个 `requestAnimationFrame` 调用 `updateMarchingAnts()`，该 action 修改 Zustand；随后 overlay 遍历全部点构造 path，并以黑白两层 stroke 两次。

复杂轮廓下，即使画面没有其他变化，也可能每秒重复 60/120 次全量路径工作。

### 2.4 `selectionPath` 目前实际存在语义耦合

`src/stores/selection.ts` 注释称 `selectionPath` 是蚂蚁线路径，但生产代码还用它：

- 移动选区时深拷贝、平移轮廓和计算 bounds；
- mask 缺失时命中测试或重建 mask；
- `freeTransformSessionUtils.ts` 用轮廓形状判断 `hard-rect` / `soft-irregular`；
- free transform preview/session 使用路径做预览。

因此不能直接把现有 `selectionPath` 简化后写回 store。这样可能让真实移动/变换结果偏离精确 mask。前置 #122 计划中“selectionPath 只用于蚂蚁线”的描述在当前代码上并不完全成立；#241 实施必须先解除这些耦合。

## 3. 目标数据模型

把真实选择语义与显示派生数据明确分开：

```text
selectionMask: ImageData | null
  唯一像素级真值；保留 0–255 Alpha

bounds
  由 alpha > 0 得出；必须精确

selectionPath
  仅保留用户创建的矢量几何（矩形/套索等）所需语义；
  mask-origin selection 可以为空，不再强制从 mask 生成全精度路径

marchingAntsLods
  纯显示派生数据；至少包含多个路径 LOD、生成 revision 和复杂度统计

selectionMaskBuildId / outline revision
  分别保护真实 mask 事务和异步显示轮廓，latest-request-wins
```

建议类型名称可按仓库风格微调，但必须满足：

1. 所有像素操作优先使用 `selectionMask`；
2. 显示 LOD 永远不能被 `pathToMask()` 或真实选区操作消费；
3. Undo/Redo 恢复 mask 后，可恢复缓存的 display LOD 或按 revision 异步重建；显示数据变化不新增历史记录；
4. `hasSelection && selectionPath.length === 0` 必须成为合法状态。

若为了减小迁移范围而保留 `selectionPath` 作为显示字段，也可以，但必须先把全部语义消费者迁移到 mask/bounds/显式 selection profile，并用测试证明显示简化不改变行为。禁止只改注释。

## 4. 目标数据流与状态变化

### 4.1 两阶段提交

建议把 layer-alpha operation 改为两阶段结果：

```text
阶段 A：exact mask ready
  GPU/CPU pixels
    -> Worker 单次扫描：原地 normalize RGB + 精确 bounds + 构建 1-byte threshold bitmap
    -> 立即把原始 RGBA buffer 转回主线程
    -> 原子提交 exact selectionMask / bounds / history
    -> 清旧蚂蚁线或标记 outline pending

阶段 B：preview outline ready
  Worker 保留的 threshold bitmap
    -> LOD raster / contour / simplification / budget
    -> 返回 marchingAntsLods + metrics
    -> 仅当 outline revision 仍匹配时更新显示数据
    -> 不写 selection history
```

这样真实选区不必等待复杂轮廓生成；即使显示路径生成较慢或失败，精确选区仍可用。

状态约束：

- 新请求开始时仍保留旧的稳定选区，沿用 #122 的 before snapshot 与 latest-request-wins；
- 阶段 A 成功后，新 exact mask 成为当前选区，旧蚂蚁线必须立即隐藏，不能继续显示与 mask 不匹配的边界；
- 阶段 B 返回前可以暂时不显示蚂蚁线，不用 bounds 矩形冒充真实边界；
- Undo、Deselect、再次 Ctrl/Cmd 点击、文档关闭或组件卸载必须取消/失效阶段 B；晚到结果不得落地；
- 阶段 B 失败不得回滚已经成功的 exact mask；记录带 revision、尺寸、复杂度的错误并保持蚂蚁线隐藏。

### 4.2 GPU/CPU 像素来源

GPU active：新增或收窄为 layer-alpha selection 专用 readback，至少做到：

- 输出仍是当前 selection store 所需的全画布 RGBA `ImageData`，默认零填充；
- 只 readback `GpuLayerStore.listTiles(layerId)` 中实际存在的 tile；未分配 tile 直接保持透明，不再为每个空 tile 映射透明纹理；
- 继续使用 chunked row copy，单次同步 CPU 工作遵守现有约 4ms frame budget；
- 不把 readback 放进 render、hover、thumbnail 或笔触路径；仍只由显式 Ctrl/Cmd 点击触发。

CPU active：保留 `syncGpuLayerToCpu()` + `getImageData()` 正常路径；不要在 GPU readback 失败时 silent fallback。

第一版不要把整个 selection mask 数据模型改成 tiled 或 alpha-only。这会扩大绘画、填充、变换、历史和持久化范围，应另开架构任务。

## 5. 预览蚂蚁线 LOD 方案

### 5.1 固定 Alpha 语义

先用 `alpha > MARCHING_ANTS_ALPHA_THRESHOLD` 生成二值预览源。该阈值对所有缩放和复杂度固定。

Worker 在 normalize 同一遍扫描中：

- 保留 exact alpha；
- 计算 `alpha > 0` 的精确 bounds；
- 写入紧凑 `Uint8Array` threshold bitmap；
- 收集 selectedPixelCount 等诊断数据。

后续轮廓只扫描 exact bounds，不再扫描 bounds 外的透明区域。

### 5.2 空间 LOD，而不是改变选择阈值

建议 Worker 一次生成 3 档显示数据，overlay 按 `displayScale` 选择，不在每次 zoom 时复制整张 mask：

| LOD | 目标 | 建议屏幕误差 | 建议总点预算 |
| --- | --- | ---: | ---: |
| fine | 正常/放大查看 | ≤ 0.75 px | 50,000 |
| medium | 常规缩小 | ≤ 1 px | 25,000 |
| coarse | 大幅缩小/超复杂 | ≤ 1.5 px | 10,000 |

上述值是首轮实现默认值；Phase 0 基准若证明不合适，可在同一常量模块调整，但必须把最终数值写入测试和 benchmark artifact。

每档建议流程：

1. 根据目标误差选择 1/2/4/8... 的整数采样步长，并限制预览 raster 最大边长；
2. 在二值源上聚合采样，保持 `alpha > 128` 语义，不得按性能动态提高 Alpha 阈值；
3. 追踪轮廓；
4. 以屏幕空间容差做 Ramer–Douglas–Peucker 或等价折线简化；
5. 丢弃在对应 LOD 下包围盒短边、面积均落入亚像素范围的轮廓；建议初值为最大尺寸 <2 px 或面积 <4 px²；
6. 若仍超过点预算，按屏幕面积从小到大丢弃轮廓并逐级提高空间容差，直到预算内；主要外轮廓优先保留；
7. 返回每档 contourCount、pointCount、droppedContourCount、tolerance、generationMs。

实现前先给现有 `traceMaskToPaths` 增加终止与复杂度保护。当前 Moore trace 的 `maxIter = width * height * 4` 对每条异常 contour 都可能过大；应改为基于预览 raster 像素数和全局边界访问预算的硬上限，超限时报告可诊断错误，不能在 Worker 中长期占用 CPU。

### 5.3 LOD 稳定性

- 使用带迟滞的 zoom 档位，避免临界缩放时 fine/medium 来回跳；
- 平移不重建 LOD，只改变 overlay transform；
- resize/DPR 改变只重新选择档位；若档位数据已存在，不重新追踪；
- skysphere 继续使用现有投影函数，但先选择 LOD 再投影，防止投影复杂度按原始点数增长；
- 同一 revision 内轮廓顺序和简化结果必须确定性稳定，避免动画时边界抖动。

## 6. 动画与绘制优化

### 6.1 15 FPS，相位按真实时间推进

不要用“每帧 +0.15”绑定显示器刷新率。改为：

- rAF 仍作为可见页面调度器；
- 仅当 `now - lastDraw >= 1000 / 15` 才画下一帧；
- dash phase 根据真实 elapsed time 计算，所以 60/120Hz 显示器速度一致；
- `document.hidden` 时停止；恢复后重置基准时间，避免相位大跳；
- 后续如能可靠得到画布高负载状态，可在绘画/缩放连续交互时冻结或降到 8 FPS；第一版 15 FPS 已是验收要求，不必为了动态 8 FPS 扩大状态耦合。

### 6.2 动画状态移出 Zustand 热路径

`marchingAntsOffset` 是 overlay 表现状态，不应每 16ms 修改全局 selection store。建议：

- offset 存在 `SelectionOverlay` ref；
- selection store 只保存 `showMarchingAnts`、mask revision 和 LOD 数据；
- 动画 tick 只触发 overlay 的命令式 redraw，不让无关 selection subscriber 重渲染；
- 如果暂时保留 store 字段用于兼容，至少停止由 rAF 调用 store action，并在后续清理无生产消费者的 action/字段。

### 6.3 缓存绘制路径

- 每个 `marchingAntsLod` + revision 构建一次组合 `Path2D`；
- 动画帧只更新 `lineDashOffset` 并对同一个 `Path2D` 做黑白两次 stroke；
- pan/zoom 通过 context transform 处理，不重新遍历 `SelectionPoint[][]`；
- LOD/revision/skysphere projection 变化时才重建缓存；
- canvas 尺寸变化需要清空后重绘，但不重新生成 contour。

## 7. 实施阶段与建议提交拆分

### Phase 0：基准与诊断

目标：确定卡顿来自 readback、Worker 还是首帧绘制，并建立可复现 fixture。

- 为 layer-alpha request 添加分段指标：`readbackMs`、`maskReadyMs`、`outlineReadyMs`、`workerNormalizeBoundsMs`、`workerOutlineMs`、`responseApplyMs`；
- overlay 记录当前 LOD、contourCount、pointCount、drawMs；只接入现有 debug/diagnostic 方式，不新增常驻用户日志噪声；
- 增加 deterministic fixture：至少包含 4096×4096 的纹理笔刷、碎岛、孔洞和软 Alpha；测试数据可程序生成，不提交巨大二进制；
- artifact 输出到现有测试/benchmark artifact 目录，并记录硬件、DPR、画布尺寸和缩放。

建议提交：`test(selection): add complex alpha outline benchmark fixture`

### Phase 1：生成链路低风险优化

- GPU layer readback 跳过未分配 tile；
- Worker 合并 normalize、exact bounds、threshold bitmap 为一次扫描；
- contour 只在 bounds 内运行；
- 锁定统一 Alpha 阈值常量及 128/129 测试；
- 保留现有最终行为，先证明 exact mask byte-for-byte 不变。

建议提交：`perf(selection): reduce layer alpha mask preparation work`

### Phase 2：解除显示路径的语义耦合

- 引入 display-only marching ants LOD contract；
- 允许 mask-origin selection 没有精确 vector path；
- 迁移 selection move、free transform、mask fallback、history snapshot 等消费者，使真实操作只依赖 exact mask/bounds/显式 profile；
- 添加“极度简化显示路径但真实操作结果不变”的回归测试。

该阶段是正确性门槛，未完成前不得把简化轮廓写入 store。

建议提交：`refactor(selection): separate mask truth from display outlines`

### Phase 3：两阶段 Worker 与 LOD

- exact mask ready 先提交；
- Worker 在 retained threshold bitmap 上生成 3 档 LOD；
- revision/stale/cancel 覆盖 mask-ready 与 outline-ready 两阶段；
- 实现空间简化、小轮廓过滤、预算和确定性排序；
- 记录最终默认阈值、容差和点预算。

建议提交：`perf(selection): generate budgeted marching ants lods`

### Phase 4：15 FPS 与 Path2D 缓存

- animation offset 移出 Zustand 热路径；
- rAF 按 15 FPS gate，并以时间推进相位；
- 缓存组合 Path2D；
- LOD 带迟滞选择；
- 验证 pan/zoom 不触发 contour 重建。

建议提交：`perf(canvas): throttle and cache marching ants rendering`

### Phase 5：验收与文档

- 跑完整自动化验证与本地 UI 验收；
- 将 before/after 指标写入 `artifacts/issue-241/` 或项目既有 artifact 位置；
- 更新 `docs/knowledge/features/selection-tool.md`，明确 mask 精确、蚂蚁线按 >50% 和 LOD 近似；
- 完成后把本计划移入 `docs/done/`，不要在实现中修改 Issue 或推送，除非用户另行要求。

建议提交：`docs(selection): document marching ants display semantics`

## 8. 预计修改范围

核心白名单：

| 文件/区域 | 计划改动 |
| --- | --- |
| `src/utils/selectionAlgorithms.ts` | 统一 threshold 常量；bounds-aware / budgeted preview tracing 或抽取新模块 |
| `src/workers/selectionFeather.worker.ts` | 单次 mask prep、两阶段 response、LOD 生成和指标 |
| `src/stores/selectionMaskOperations.ts` | 两阶段协议、取消与 stale guard |
| `src/stores/selection.ts` | exact mask 与 display outline 状态分离、snapshot/revision |
| `src/stores/selectionGeometry.ts` | 不再强制每个 mask 生成全精度 semantic path |
| `src/components/Canvas/canvasRuntime/useLayerAlphaSelection.ts` | 分段计时、mask/outline 两阶段落地 |
| `src/gpu/layers/gpuCanvasRendererReadback.ts` | layer-only sparse allocated-tile readback |
| `src/gpu/layers/GpuCanvasRenderer.ts` | 暴露专用 readback/必要 generation 信息 |
| `src/components/Canvas/SelectionOverlay.tsx` | LOD、Path2D、15 FPS、本地动画状态 |
| `src/components/Canvas/freeTransform/*` | 移除对简化显示路径的语义依赖 |
| `src/components/Canvas/layerOperations/shared.ts` | mask truth 优先，禁止 display path 反栅格化 |

测试至少覆盖：

- `src/stores/__tests__/selection.layerAlpha.test.ts`
- `src/stores/__tests__/selectionMaskOperations.test.ts`
- `src/components/Canvas/canvasRuntime/useLayerAlphaSelection.test.tsx`
- `src/components/Canvas/__tests__/SelectionOverlay.test.tsx`
- selection move / free transform 现有相关测试
- GPU readback 单元测试（新增专用测试文件或扩展现有 readback 测试）

允许新建聚焦模块，例如 `src/utils/marchingAntsLod.ts` 与对应测试；不要把全部算法继续堆入已承担 mask boolean/trace 的大文件。实际新增前先检查现有模块 seam。

## 9. 自动化测试矩阵

### 精确 mask 契约

1. Alpha `[0, 64, 128, 129, 255]` 经 Ctrl/Cmd load 后逐字节保留权重；
2. display path 不包含 128，包含 129；
3. display LOD 极度简化后，fill/brush/move/free-transform 输出与未简化 mask 基线逐像素相同；
4. empty alpha 清选区，Undo 恢复；
5. display outline failure 不回滚 exact mask，也不新增第二条 history。

### 异步与取消

1. 连续点击 A/B：A 的 mask-ready 和 outline-ready 都不能覆盖 B；
2. mask-ready 后立即 Undo/Deselect：晚到 outline 被丢弃；
3. unmount/document close 终止 Worker，恢复规则符合 #122；
4. GPU readback 失败不 silent fallback，旧稳定选区恢复；
5. outline 阶段失败：新 exact mask 保留、outline pending 清理、无未处理 rejection。

### LOD 与复杂度

1. 同一输入同一 LOD 输出确定性一致；
2. 每档 pointCount 不超过预算；
3. 主要大轮廓保留，亚像素碎岛可丢弃；
4. zoom 档位迟滞无临界抖动；pan 不重建 LOD；
5. 异常 contour 命中全局预算后及时失败或降级，不出现无限/超长循环；
6. skysphere 先选 LOD 再投影，seam 现有语义不回归。

### 动画

1. 模拟 60Hz 与 120Hz rAF，1 秒内 draw 次数约 15 且 dash 速度一致；
2. hidden 状态不绘制；
3. animation tick 不调用 selection store mutation；
4. 同 revision 的 Path2D 只构建一次；pan/phase 变化只重画不重建 contour。

### GPU readback

1. 只对 `listTiles(layerId)` 中存在的 tile 发起 readback；
2. 未分配区域在输出中严格为透明；
3. 边缘 tile 尺寸与位置正确；
4. 与旧 full-grid readback 在相同 resident layer 上逐字节一致；
5. 空图层不做 texture map，直接返回全透明 ImageData。

## 10. 性能验收与 artifacts

Phase 0 先在同一机器、同一 fixture、同一缩放下记录 baseline。最终至少满足：

- 主线程不出现由 contour 序列化、Zustand commit 或 overlay path 构建造成的 >50ms long task；
- exact mask ready 与 first ants visible 分开报告，不能只用总耗时掩盖真实选区提交；
- 复杂 fixture 的 outline 点数严格受 LOD 预算约束；
- 静止选区动画稳定约 15 FPS，不随 60/120Hz 显示器翻倍；
- overlay `drawMs` p95 目标 <4ms；若目标机未达到，优先降低显示点预算，不改 Alpha 阈值；
- Ctrl/Cmd load 的 exact mask 结果与优化前逐字节相同；
- before/after 报告包含 readback、mask-ready、outline-ready、point count、draw p50/p95。

不要在没有 baseline 的情况下承诺任意画布都满足固定端到端毫秒数。文档尺寸、resident tile 数和 GPU map 延迟会显著影响结果；验收采用相同 fixture 的分段指标与 UI 响应性。

## 11. 验证命令

改动涉及 `src/**`，实施 Agent 必须使用项目 `code-change-verification` skill，并按其输出契约执行。建议由窄到宽：

```bash
pnpm exec vitest run src/utils/__tests__/marchingAntsLod.test.ts src/stores/__tests__/selection.layerAlpha.test.ts src/stores/__tests__/selection.maskOrigin.test.ts src/components/Canvas/__tests__/SelectionOverlay.animation.test.tsx src/components/Canvas/__tests__/useFreeTransformTool.test.ts src/components/Canvas/freeTransform/useFreeTransformSessionController.test.tsx src/gpu/layers/gpuCanvasRendererReadback.test.ts
pnpm verify:quick
pnpm verify:standard
```

如果修改 GPU readback，再加入对应 GPU 单测。最终只运行所需的最高验证层级；若已运行 `verify:strict`，不要重复 `verify:standard`/`check:all`。

本地视觉验收使用 Codex 内置浏览器，启动前确认 URL 与 dev server：

1. 打开复杂纹理 fixture；
2. Ctrl/Cmd 点缩略图，确认软 Alpha 真实影响绘画/填充，但 ≤128 区域不显示边界；
3. 缩放跨 LOD，主要轮廓稳定，无明显跳位；
4. 连续 pan/zoom，画布交互不因蚂蚁线明显掉帧；
5. 观察动画约 15 FPS，但移动方向与速度连续；
6. Undo/Redo、Deselect、再次加载、移动和 free transform 精确性无回归；
7. 验证结束后关闭开发进程。

## 12. 失败处理与回退策略

- sparse GPU readback 若无法证明与旧路径逐字节等价，保留旧 readback，先交付 Worker/overlay 优化；不得用 CPU silent fallback 掩盖 GPU 错误。
- display LOD 超预算时继续提高空间容差/丢弃最小屏幕轮廓；不得修改真实 mask、exact bounds 或 Alpha 阈值。
- outline Worker 失败时保留 exact mask，隐藏蚂蚁线并清 pending；日志必须包含 request/revision、文档尺寸、bounds、LOD、point/iteration budget 与错误。
- 两阶段协议若出现 history 双写，停止继续优化，先修复为 mask-ready 只写一次历史、outline-ready 零历史。
- 任何消费者仍从 `marchingAntsLods`/简化路径重建 mask，视为阻断性正确性缺陷。
- 不吞异常；可恢复的 display-only 边界必须记录上下文，真实 mask/readback 失败沿用 #122 的原子恢复和错误 toast。

## 13. 明确不做

- 不修改选区的 0–255 Alpha 真值或把它二值化；
- 不用提高 Alpha 阈值解决复杂度；
- 不把所有选区改成 tiled/alpha-only 数据模型；
- 不重写绘画、填充、GPU selection pipeline；
- 不处理 WinTab/PointerEvent 输入链路；
- 不新增用户设置开关，首轮采用内部常量与自动 LOD；
- 不在本任务顺手修复无关 selection/free-transform 问题；
- 不部署、不推送、不修改 GitHub Issue，除非用户另行明确要求。

## 14. 实质开放问题

以下问题在 Phase 0 后决定，不阻塞先做指标与低风险优化：

1. 参考性能 fixture 最终采用 4096 还是 8192 文档；应选择能稳定复现 #241 的最小尺寸。
2. fine/medium/coarse 的最终点预算是否需要按 DPR 调整；建议先按 CSS 屏幕误差，不按设备像素放大预算。
3. 小轮廓过滤使用 bbox + 面积还是 connected-component pixel area；先以视觉稳定和确定性为准，基准后选更低成本者。
4. 阶段 A 到阶段 B 之间是否需要短暂 pending 指示。第一版建议不新增 UI：隐藏不匹配的旧蚂蚁线，outline ready 后显示。

Alpha 阈值、真实 mask 精确性和 15 FPS 已由用户对齐，不属于开放问题。

## 15. 建议 Skills

后续实施 Agent 应按顺序使用：

1. `code-change-verification`：任何 `src/**` 改动后的强制验证；
2. `codebase-design`：处理 display outline coordinator seam 和 >1000 行 store 设计审查；
3. `browser:control-in-app-browser`：本地 UI、缩放、平移和视觉验收；
4. `code-review`：完成实现后复核“显示近似不得进入真实 mask”这一核心边界；
5. `code-simplifier`：仅在功能、测试和性能验收通过后，对本次改动范围做行为保持清理。

本任务不需要 `wintab-trace-triage`，因为问题不涉及原生输入与 PointerEvent 一致性。

## 16. 2026-07-18 完成记录

### 16.1 正确性与生命周期收口

- LOD 改为通过 `forEachBinaryMaskContour()` 流式消费原始轮廓，不再先持有全部 raw contour；迭代预算仍由 tracing module 统一约束。
- benchmark 明确路由到 `unit-node`，Node 测试环境提供最小 `ImageData` adapter；生产 DOM tsconfig 不再收集 Node-only benchmark。
- layer-alpha hook 在 exact mask 提交后继续跟踪 outline phase；unmount 会 terminate Phase B，但不会回滚已落地的精确 mask。新增回归测试覆盖该行为。
- free-transform 预览不再对 transformed exact mask 执行无预算 `traceMaskToPaths()`；像素变换仍使用 exact mask，预览只投影已有 semantic path 或 fine display LOD。
- outline rejection 由 store continuation 带 request、尺寸和 bounds 上下文记录；mask phase 尚未暴露 continuation 时不再创建额外未处理 rejection。

### 16.2 性能 artifact

Mac mini（Apple M4 / 16GB）4096×4096 deterministic fixture：

- legacy：127,220 contours / 2,028,280 points；总计 317.79ms；
- after：mask prep 50.10ms；三档 outline 288.45ms；总计 338.81ms；
- fine 49,998 / medium 24,985 / coarse 9,999 points，均严格在预算内；
- exact mask byte-for-byte 一致。

当前实现的收益是 exact mask 先提交、Phase B Worker 隔离，以及序列化/overlay 绘制点数有界；本 fixture 的 Worker 总计算时间未降低，因此不把结果表述为端到端加速。报告：`artifacts/issue-241/marching-ants-benchmark.{json,md}`。

### 16.3 `selection.ts` >1000 行设计审查

`src/stores/selection.ts` 实施中曾达到 1016 行，触发项目 soft limit；已将 hit-testing seam 提取到 `selectionHitTesting.ts`，最终为 996 行，降为 action-threshold warning。审查结论：本次不继续扩大拆分，理由如下：

- selection truth、history transaction 与 latest-request-wins 仍需在同一 Zustand mutation seam 原子提交；此时提取 shallow coordinator 会扩大跨模块状态接口并增加 stale/history 双写风险。
- Worker 生命周期、mask prep、display LOD 算法与诊断已分别位于 `selectionMaskOperations.ts`、`selectionFeather.worker.ts`、`marchingAntsLod.ts` 和 `layerAlphaSelectionPerfDiag.ts`；store 只保留事务编排和状态落地。
- 后续若继续增加第三种异步 selection source，应提取真正拥有 request/revision/Phase A/Phase B 状态机的 display-outline coordinator module；在第二个 adapter 出现前不引入假 seam。

### 16.4 验证

- 聚焦测试：109/109 通过；另新增 Phase B unmount 回归后 layer-alpha 聚焦测试 25/25 通过。
- `code-change-verification --profile standard --json`：成功；`verify:standard` 全量通过。
- `marchingAntsPerf.test.ts`：1/1 通过并生成 artifact。
- 最终项目级结果与内置浏览器检查记录在提交前的交付摘要中。
