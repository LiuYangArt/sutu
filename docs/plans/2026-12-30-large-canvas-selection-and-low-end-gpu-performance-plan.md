# Sutu 大画布（6000+）、选区首笔卡顿与中低端显卡性能优化实施计划

> **日期**：2026-12-30（已合入源码级架构与防坑评审修正）  
> **目标受众**：后续执行优化的 AI 代理与维护开发者（跨会话可直接按本计划分阶段落地）  
> **产品约束**：纯底层性能优化，**严禁改变任何既有用户体验、交互手势、快捷键与最终像素视觉结果**。  
> **覆盖场景**：6000×6000 及以上大画布、500–1500px 大笔刷、选区内绘画、多图层混合，以及中低端独显/核显（4–8 GB VRAM 或统一内存、50–250 GB/s 显存带宽）下的流畅体验。

---

## 1. 执行协议与不可退让边界（给后续会话 AI 必读）

在按本计划改动代码前，必须遵守以下仓库硬规则：

1. **GPU-First 底线**：实时绘画帧内禁止新增 GPU→CPU readback；CPU 仅用于无 WebGPU 时的 fallback、一致性测试、以及导出/保存/CPU 工具消费时的按需显式同步。
2. **输入链路单入口**：不得绕过 `UnifiedSessionRouterV3 + IngressGateStateV3`；不得用 `native_pump` 作为主消费路径；若改动输入或起笔状态机，必须补充入口回归测试。
3. **像素数学一致性**：不得改变 Alpha Darken、Wet Edge、Dual Brush、Pattern（含 `textureEachTip` 开/关）、图层 27 种混合模式（特别注意 `normal` 与 `dissolve` 的区分）及选区羽化的最终像素语义；涉及 Shader/合成逻辑改造必须运行 CPU/GPU 一致性测试。
4. **WebGPU 资源安全销毁与局部清零铁律**：
   - 所有动态替换或缓存淘汰（包括 `GpuLayerStore` / `belowCache` / `aboveCache` / `composedTileCache` / `SelectionMaskGpu`）的 `GPUTexture` / `GPUBuffer` 必须经 `deferGpuResourceDestroy(...)`（见 `src/gpu/utils/deferGpuResourceDestroy.ts`）或在 `device.queue.onSubmittedWorkDone()` 后销毁，**严禁在在途命令可能仍引用资源时同步调用 `.destroy()`**。
   - **WebGPU `loadOp: 'clear'` 规范红线**：`beginRenderPass` 的 `loadOp: 'clear'` 永远清零**整张目标纹理**，完全忽略 `setViewport` 和 `setScissorRect`！任何“局部矩形清零”严禁使用 `loadOp: 'clear'`，必须使用 `loadOp: 'load' + setScissorRect + 全零 Quad 绘制` 或局部 `queue.writeTexture` 零缓冲。
5. **文件体积门禁（`pnpm check:file-size`）**：`GpuCanvasRenderer.ts`（2151 行）、`src/components/Canvas/index.tsx`（1153 行）、`src/stores/selection.ts`（997 行）等文件体量已大。**禁止向这些文件持续追加大段实现**，新增逻辑必须拆分为独立模块化 helper 文件，主类/主 Hook 仅做编排调用。
6. **源码静态断言测试注意**：以下测试使用 `?raw` 对源码或 WGSL 字符串做静态断言：
   - `src/gpu/layers/GpuCanvasRenderer.transform.test.ts`（断言 `SelectionMaskGpu.ts`、`GpuCanvasRenderer.ts` 等）
   - `src/gpu/layers/tileCurvesCompositeShader.test.ts`
   - `src/gpu/layers/tileSelectionFillCompositeShader.test.ts`
   - `src/gpu/layers/tileTransformCompositeShader.test.ts`
   - `src/components/Canvas/__tests__/selectionAutoFillGpuWiring.test.ts`
   修改对应文件时必须同步核对并更新测试（优先升级为等价的行为级测试 + 保留关键不变量）。
7. **分阶段提交与验证**：
   - 每个 Phase 完成后运行 `pnpm verify:standard`（并跑该 Phase 对应的专项单测与 benchmark）。
   - 合并前运行 `pnpm verify:strict`。
   - 禁止未经用户明确要求执行 `git commit` / `git push` 或新建分支。

---

## 2. 问题根因全景（已通过代码只读验证）

### 2.1 专项痛点：为什么“大画布下画完选区，在选区里画第一笔一定卡”？

以下 4 条链路在用户“拉完选区松手 → 切画笔（B）→ 在选区里落第一笔”的 0–800ms 窗口内连续撞车，但在第二笔时全部消失，因此体感表现为“**选区里第一笔必卡，后面就顺了**”：

| 序号 | 根因环节 | 代码定位 | 6000×6000 画布下的真实代价 |
| :--- | :--- | :--- | :--- |
| **A1** | **选区 Worker 冷启动 + 144 MB 分配/主线程同步克隆 + 多次整图扫描 + 算完即弃的轮廓追踪** | `src/stores/selection.ts` (`commitSelection`, L353–445)<br>`src/stores/selectionMaskOperations.ts` (L304–350, L430–441)<br>`src/workers/selectionFeather.worker.ts` (L59–163)<br>`src/utils/selectionAlgorithms.ts` (`traceMaskToPaths`, L190–200) | 1. 每次提交都 `new Worker()` 冷启动，跑完即 `terminate()`。<br>2. 每次分配全画布 6000×6000 RGBA `ImageData`（**144 MB**）；在布尔加/减/交或羽化当前选区时，主线程还调用 `cloneImageDataPayload` **同步拷贝 144 MB**（主线程直接卡 40–90ms）。<br>3. `deriveBounds(hardShape)` + `deriveBounds(mask)` + `traceMaskToPaths(mask)` 共做 **3 次全图 3600 万像素扫描** + 分配 36 MB `Uint8Array` + Moore-Neighbor 轮廓追踪。<br>4. 当 `mode === 'new' && featherRadiusPx === 0`（最常见新建选区）时，`selection.ts:432` **直接丢弃 Worker 辛苦算出的 `result.path`**。整个流程耗时可达 **250–800ms**。 |
| **A2** | **蚂蚁线先亮起，但落第一笔撞上 `selectionMaskPending` 吞点** | `src/stores/selection.ts` (L390–406)<br>`src/components/Canvas/useBrushRenderer.ts` (L440–445)<br>`src/components/Canvas/canvasRuntime/useCanvasBrushConfig.ts` (L190–194) | 松手瞬间同步写入 `selectionPath`，蚂蚁线立刻出现让用户以为选区已就绪；但若用户在 Worker 结束前落第一笔，`useBrushRenderer.ts:443` 因 `selectionMaskPending === true` **直接 `return` 丢弃前半段笔触**，体感表现为落笔卡死不出墨。 |
| **A3** | **主线程同步 3600 万次循环抽 Alpha + 36.86 MB 全图纹理重建上传，且首次驻留落在第一笔首帧** | `src/components/Canvas/canvasRuntime/useCanvasCurvesRuntime.ts` (L166, L171, L431–436)<br>`src/components/Canvas/canvasRuntime/useCanvasGpuFillAndGradientCommit.ts` (L122)<br>`src/gpu/layers/SelectionMaskGpu.ts` (L39–92) | Worker 返回 `selectionMask`（或工具会话结束恢复选区）后，`setSelectionMask(selectionMask ?? null)` **未传 `bounds`**（且即便传了 `bounds`，`SelectionMaskGpu.ts:55` 遇到 `partialUpload` 仍会销毁并重建整张 36 MB 纹理！）。<br>`SelectionMaskGpu.update()` 在 **JS 主线程同步分配 36.86 MB `Uint8Array` 并单循环遍历 36,000,000 像素**抽 Alpha，再 `writeTexture` 同步跨进程上传 36.86 MB，**冻结主线程 80–250ms+**；上传与布局转换直到**第一笔第一帧 `renderLayerStackFrame`** 提交时才真正执行，第二笔已在 VRAM 热身完毕故不再卡。 |
| **A4** | **无 selector 全量 Zustand 订阅导致选区状态变化触发整棵 `Canvas` 树重渲染** | `src/components/Canvas/useCursor.ts` (L500)<br>`src/components/Canvas/useSelectionHandler.ts` (L76–90)<br>`src/components/Canvas/canvasRuntime/useCanvasSelectionRuntime.ts` (L94)<br>`src/components/Canvas/canvasRuntime/useCanvasStoreViewportRuntime.ts` (L20–145) | `useSelectionStore()` 等处无 selector 全量解构，导致 `selectionMaskPending`、`selectionMask`、`marchingAntsOutline`、`creationPoints` 每次变更都触发整个 `Canvas` 顶层组件及数十个 Hook 重跑。 |

---

### 2.2 系统瓶颈：中低端显卡/核显在 6000+ 大画布 + 大笔刷下的 6 大压垮点

旗舰独显（16–24 GB VRAM，500–1000 GB/s 带宽）可以硬扛以下开销，但在主流/轻薄本配置（4–8 GB VRAM 或核显共享内存，50–250 GB/s 带宽）上会迅速触发掉帧、拖尾与 WDDM 显存换页卡顿：

| 序号 | 瓶颈模块 | 代码定位 | 6000×6000（144 Tile）+ 800px 笔刷 + 5 图层的实际代价 |
| :--- | :--- | :--- | :--- |
| **B1** | **每帧重算全画布全部 Tile + 逐 Tile 独立开关 Swapchain RenderPass + 无 `aboveCache` + 每帧新建 `scratchView` 破坏缓存** | `src/gpu/layers/GpuCanvasRenderer.ts` (L839, L848–1032, L2093–2115)<br>`src/gpu/layers/gpuCanvasRendererComposite.ts` (L139–165, L294–496) | `rebuildVisibleTiles()` 是全画布 144 Tile（无视口/脏区裁剪）。每帧画一笔即使用户只碰 3 个 Tile，仍跑 144×ActivePreview + 144×ActiveBlend + 144×4×AboveBlend + **144 次独立 Swapchain RenderPass** ≈ **1,008 RenderPass/帧**、**864+ 次 `createBindGroup` 与 `queue.writeBuffer`**；且 L839 每帧 `scratchTexture.createView()` 新建视图实例。 |
| **B2** | **WebGPU Swapchain 固定全文档 6000×6000 + 每帧白清 6000×6000 2D 画布** | `src/components/Canvas/canvasUi/CanvasSurface.tsx` (L288–329)<br>`src/components/Canvas/index.tsx` (L1127–1130)<br>`src/components/Canvas/useStrokeProcessor.ts` (L254–267) | WebGPU `<canvas>` 分配 6000×6000 Swapchain（双/三缓冲 **288–432 MB VRAM**）靠 CSS `scale()` 缩放；同时 GPU 显示模式下每帧仍对 6000×6000 的 2D `.main-canvas` 执行 `ctx.clearRect(0, 0, 6000, 6000)`。 |
| **B3** | **Scratch 全画布 `rgba16float` Ping-Pong + 每次 Flush 拷贝整笔累计 `dirtyRect` + 纯逐像素后处理全量重跑** | `src/gpu/resources/PingPongBuffer.ts` (L25–67, L180–206)<br>`src/gpu/strokeAccumulator/primaryFlush.ts` (L224–239, L337–348)<br>`src/gpu/strokeAccumulator/dualPost.ts` (L160, L254, L317–412)<br>`src/gpu/strokeAccumulator/postProcess.ts` (L186–246)<br>`src/gpu/strokeAccumulator/runtimeLifecycle.ts` (L172–217) | 1. 常驻 Scratch 占 **576 MB**（开双笔刷 **1.44 GB**），每次落笔全图清零 + 清无用的 2D `previewCanvas`。<br>2. 每次 flush 拷贝整笔累计 `dirtyRect`（长笔画每帧搬运 **128–288 MB**，双向带宽 **256–576 MB/帧**）；双笔刷每 128 Dab 全图 `copySourceToDest`（288 MB）。<br>3. Wet Edge / Dual Blend / Stroke-level Pattern 均为纯逐像素点运算，却每帧按整笔累计 `dirtyRect` 重算。 |
| **B4** | **大笔刷 Compute Shader 无 Tile Dab 裁剪 + 纹理笔刷逐像素 `cos/sin` 与 4× 手动 `textureLoad`** | `src/gpu/pipeline/ComputeBrushPipeline.ts` (L261–282)<br>`src/gpu/pipeline/ComputeTextureBrushPipeline.ts` (L276–297)<br>`src/gpu/shaders/computeTextureBrush.wgsl` (L172–197, L430–460)<br>`src/gpu/resources/TextureAtlas.ts` (L196–216)<br>`src/gpu/resources/InstanceBuffer.ts` (L101–148)<br>`src/gpu/resources/TextureInstanceBuffer.ts` (L92–128) | 1. 仅按 200 万像素拆 1414×1414 大块，所有像素线程均遍历批内全部 ≤64 Dab。<br>2. `computeTextureBrush.wgsl` 内层循环逐像素算 `cos(-angle)`/`sin(-angle)` 并用 4 次 `textureLoad` 手算双线性，且笔刷纹理无 Mipmap。<br>3. 废弃的 Vertex `InstanceBuffer`/`TextureInstanceBuffer` 每次 flush 仍做多余 `writeBuffer` 与数组拷贝。 |
| **B5** | **连笔顿挫：抬笔强等 GPU 排空 + 16ms 后串行全量脏 Tile Readback + 同步缩略图** | `src/gpu/GPUStrokeAccumulator.ts` (L842–855)<br>`src/gpu/strokeAccumulator/finalize.ts` (L35–48)<br>`src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts` (L287–328)<br>`src/gpu/layers/gpuCanvasRendererReadback.ts` (L57–113)<br>`src/utils/layerThumbnail.ts` (L20–39) | 1. GPU 显示无预览读回模式下，抬笔仍无条件 `await device.queue.onSubmittedWorkDone()`，借 `finishingPromiseRef` 阻塞下一笔。<br>2. 抬笔仅 1 帧（16ms）即对全部脏 Tile（大笔刷可达 30–80 个）串行 `createBuffer → submit → mapAsync → putImageData`，**单批中途不检查 `isDrawingRef.current`**，直接撞击下一笔。<br>3. 抬笔同步对 6000×6000 2D canvas `drawImage + toDataURL` 生成缩略图。 |
| **B6** | **显存预算统计失真 + 淘汰缺页丢画隐患（耦合 Bug）** | `src/gpu/layers/GpuLayerStore.ts` (L113–129, L229–231)<br>`src/gpu/layers/gpuCanvasRendererComposite.ts` (L123–137)<br>`src/gpu/layers/ResidencyBudget.ts` (L4–7) | `TileResidencyManager` 注册的 key 是 `"x_y"` 不含 `layerId`，10 个满图层只被计为 1 层（144 MB < 默认 512 MB 预算），掩盖了另一个致命缺陷：`onEvict` 直接 `layer.delete(key); texture.destroy()`（既不保护未回写 CPU 的脏 Tile、未延迟销毁，被淘汰的干净 Tile 渲染时 `resolveLayerTileRef` 也不会从 CPU 重传而是变成透明空洞！）。 |

---

## 3. 分阶段实施路线图（Phase 0 → Phase 6）

> **跨会话建议**：建议按“Phase 0 + Phase 1”、“Phase 2”、“Phase 3”、“Phase 4”、“Phase 5”、“Phase 6”拆分到 4–6 个独立会话依次执行；每个 Phase 独立验收、可独立回滚。

---

### Phase 0：建立 6000×6000 选区首笔与大笔刷确定性基准（前置必做）

**目标**：在动代码前拿到可复现量化基线，避免“靠体感调优”。

#### 实现要点
1. 新增基准脚本 `scripts/large-canvas-perf-benchmark.mjs`（参考现有 `scripts/fan-brush-performance-benchmark.mjs` 结构）或在 `e2e/benchmark.spec.ts` 中新增固定场景组：
   - **场景 S1（选区首笔与布尔选区延迟）**：6000×6000 文档，依次创建 1000×1000 矩形选区、`add` 叠加自由套索选区 → 记录 `mainThreadCloneMs`、`workerCommitMs`、`mainThreadMaskUploadMs`、`firstStrokeInputToFrameMs`、`secondStrokeInputToFrameMs`、选区首笔是否出现 `selectionMaskPending` 丢点计数。
   - **场景 S2（大画布多图层长笔画）**：6000×6000 文档、5 可见图层（活跃层在倒数第 2 层，上方 3 层）、800px 软圆笔刷 & 800px 纹理笔刷，对角线 200 点快划 → 记录每帧 `flushCopyBytes`、`computeDispatchMs`、`renderLayerStackPassCount`、`renderLayerStackMs`、`frameP50/P95/P99`。
   - **场景 S3（快速连笔）**：间隔 40ms 连续 5 笔大笔刷 → 记录 `prepareEndStrokeWaitMs`、`readbackStallMs`、笔间起笔阻塞时长。
   - **场景 S4（多图层显存驻留与安全淘汰）**：6000×6000 + 6 图层，检查 `TileResidencyManager.getUsedBytes()` 与真实分配 Tile 字节总和的一致性，以及预算受限触发淘汰后画面像素是否 0 丢失。
   - **场景 S5（延迟同步窗口与多笔 GPU History 压力）**：连续 25 笔大笔刷 + 停笔 50ms 内立即触发依赖 CPU 图层的操作（如提取图层 Alpha 选区），验证按需同步耗时与像素正确性。
2. 仅在诊断开关启用时输出阶段耗时（不污染默认热路径性能），并将基线 JSON 报告保存到 `docs/benchmarks/` 或 `debug_output/`。

#### 完成标准
- 能用单条命令输出 S1–S5 基线数据，清晰复现“选区后第一笔延迟 >> 第二笔”以及每帧 RenderPass / CopyBytes 指标。

---

### Phase 1（P0 · 首要解决核心痛点）：根治“大画布选区后第一笔必卡”

**目标**：6000×6000 画布上画完选区（含新建与加/减/交布尔选区）后立刻切画笔落第一笔，实现 **零吞点、主线程 0 大缓冲克隆、主线程上传 < 3ms、Worker 构建 < 20ms、首笔与第二笔无体感差异**。

#### 1.1 Worker 常驻复用 + 兼容两阶段 `outlineReady` 状态机
- **文件**：`src/stores/selectionMaskOperations.ts`（将 Worker 生命周期与请求调度抽到新文件 `src/stores/selectionMaskWorkerClient.ts`）。
- **改造**：
  - 将 `WorkerSelectionMaskOperationAdapter` 改为**延迟创建、常驻复用单例 Worker**；每次请求完成后**不再调用 `worker.terminate()`**，仅清理本次回调状态。
  - **关键防坑（兼容两阶段 `outlineReady`）**：现有代码在 `this.worker` 非空时直接 `throw new Error('Selection mask Worker is already active')`，且 `replace-from-layer-alpha` 分两阶段返回（先回 `mask_ready`，Worker 随后继续计算并回传 `outline_ready`）。改造后必须移除该互斥报错：
    - 适配器按递增 `requestId` 路由响应，收到小于当前活跃 `requestId` 的旧 `outline_ready` / `done` 消息直接安全丢弃；
    - 当旧请求仅处于后台 Phase B（`outline` 生成）时，新请求直接通过 `postMessage` 排队复用同一个常驻 Worker；仅当重耗时 Phase A（如超大半径羽化）正在执行且被用户新请求 `superseded` 抢占，或触发 `worker.onerror` 时，才 `terminate()` 旧 Worker 并在下次按需重建。
  - 在首次切到选区工具（`select` / `lasso`）或应用空闲时预热一次常驻 Worker。

#### 1.2 消除主线程 144 MB 同步克隆、Worker 全画布冗余扫描与无用轮廓追踪
- **文件**：`src/workers/selectionFeather.worker.ts`、`src/stores/selectionMaskOperations.ts`、`src/stores/selection.ts`、新建 `src/stores/selectionGpuMaskPayload.ts`。
- **改造**：
  1. **跳过算完即弃的轮廓追踪**：
     - `commit-shape` 请求参数新增 `skipPathTrace?: boolean`。当 `mode === 'new' && featherRadiusPx === 0` 时传 `skipPathTrace: true`，Worker 直接跳过 `traceMaskToPaths(mask)` 返回 `path: []`（前端沿用已有精确 `clippedGeometry.selectionPath`）。
  2. **局部区域光栅化与局部边界计算（避免触碰 `bounds` 外内存页）**：
     - `rasterizePath` 在局部 `OffscreenCanvas(localWidth, localHeight)` 光栅化时直接统计非零 alpha 的精确 `hardBounds`，**彻底删除第一次全图 3600 万像素 `deriveBounds(hardShape)`**。
     - 当 `mode === 'new' && featherRadiusPx === 0` 时，最终 `bounds` 即 `hardBounds`，**删除第二次全图 `deriveBounds(mask)`**（注意：向返回的全画布 `ImageData` 拷贝时**仅写入 `hardBounds` 行列**，切勿遍历或手动写 `bounds` 外的像素，利用 OS/V8 对新 `ArrayBuffer` 的惰性零页机制避免 144 MB 物理页缺页开销）。
     - 羽化仅扫描 `hardBounds` 外扩 `ceil(3 * radiusPx)` 的局部矩形；布尔运算（`add/subtract/intersect`）仅在 `union(baseBounds, shapeBounds)`（`intersect` 为交集矩形）内读写与重算 `bounds`。
  3. **Worker 内镜像缓存单通道 Alpha（消灭布尔/羽化时主线程 144 MB `cloneImageDataPayload`）**：
     - 常驻 Worker 内部维护最近一次提交的单通道 `Uint8Array` 掩码镜像 `{ width, height, alpha: Uint8Array, bounds, revision }`（6000×6000 仅 36 MB，新建时只清零上次的 `bounds` 即可复用！）。
     - 主线程在 `commit-shape`（`add/subtract/intersect`）或 `feather-current` 时传入 `baseRevision`：若与 Worker 内缓存 `revision` 命中，**主线程传 `baseMask: null`（0 字节克隆！）**，直接由 Worker 用内部镜像合并；仅在缓存未命中（如主线程刚执行过同步 `invertSelection` / `translateSelectionMask` / 历史快照恢复）时才回退传输 `baseMask` 并刷新 Worker 镜像。
  4. **Worker 直接产出局部 R8 GPU 上传缓冲（彻底消灭主线程 3600 万次循环）**：
     - 新增 `SelectionGpuR8Upload`（`src/stores/selectionGpuMaskPayload.ts`）：
       ```ts
       export interface SelectionGpuR8Upload {
         width: number;          // 文档宽
         height: number;         // 文档高
         bounds: { left: number; top: number; right: number; bottom: number }; // 精确非空矩形（空选区为 null）
         bytesPerRow: number;    // alignTo(boundsWidth, 256)
         data: Uint8Array;       // 仅覆盖 bounds 的 256B 对齐 R8 数据（1000×1000 仅 ~1 MB，而非 36.86 MB）
       }
       ```
     - Worker 在产出局部掩码的同时顺带填好 `SelectionGpuR8Upload`，通过 `Transferable` 零拷贝传回主线程并存入 `useSelectionStore`（随 `selectionMask` 同步更新/置空）。

#### 1.3 `SelectionMaskGpu` 复用纹理 + 安全局部清零上传 + 统一多工具恢复入口
- **文件**：`src/gpu/layers/SelectionMaskGpu.ts`、`src/gpu/layers/GpuCanvasRenderer.ts`、新建 `src/components/Canvas/canvasRuntime/useCanvasGpuSelectionSync.ts`，并同步更新 `useCanvasCurvesRuntime.ts`、`useCanvasGpuFillAndGradientCommit.ts`、`useCanvasGpuMovePreviewPipeline.ts`。
- **改造**：
  1. **复用整张 `r8unorm` 纹理 + 预分配零缓冲局部清零（避开 `loadOp: 'clear'` 陷阱）**：
     - 保持 `SelectionMaskGpu` 纹理尺寸为 `[documentWidth, documentHeight]`（无需改动 5 个消费 Shader 及 `1×1 whiteMaskView` 无选区快路径）。
     - 当文档尺寸未变且 `this.texture !== null` 时，**去掉 `if (partialUpload)` 重建整张 36 MB 纹理的逻辑**！
     - `SelectionMaskGpu` 记录 `lastNonZeroRect: UploadRect | null` 和按需扩容复用的全零 `zeroScratch: Uint8Array`：更新选区时，对 `lastNonZeroRect` 中未被新 `uploadRect` 覆盖的矩形差集（0～4 个子矩形，或直接对 `lastNonZeroRect`）调用 `device.queue.writeTexture` 写入全零 `zeroScratch`（1000×1000 仅 1 MB，耗时 < 0.3ms，**严禁误用会清全图的 `loadOp: 'clear'` RenderPass**），随后对新 `uploadRect` 直接 `writeTexture(gpuMaskR8.data)`（主线程 **0 像素循环、0 内存分配**；若无 `gpuMaskR8` 如同步反选/移动，则仅在传入的 `bounds` 内抽 Alpha 上传）。
     - **提前冲刷队列**：`SelectionMaskGpu.update()` 完成 `writeTexture` 后，若当前不在活跃渲染编码中，立即提交一次空 Encoder `device.queue.submit([device.createCommandEncoder().finish()])`，让驱动在落笔前完成 DMA 上传，不把首次上传挤压到第一笔首帧。
  2. **统一所有共享 `setSelectionMask` 调用方与恢复入口（防退化）**：
     - `GpuCanvasRenderer.selectionMask` 是渲染器级共享单例，Curves、Fill/Gradient、Move Tool 都会在各自会话中调用 `gpuRenderer.setSelectionMask(...)` 并在结束时恢复 Store 选区。
     - 抽出统一的 `syncStoreSelectionMaskToGpu(gpuRenderer)` 辅助函数（内部从 `useSelectionStore.getState()` 读取 `{ selectionMask, bounds, gpuMaskR8 }` 一并传入 `setSelectionMask`），让 `useCanvasGpuSelectionSync` 以及 Curves / Fill / Gradient / Move 的会话恢复逻辑全部走该入口，杜绝任何工具退回无 `bounds` 的 36.86 MB 全图上传。
  3. 同步更新 `GpuCanvasRenderer.transform.test.ts` 与 `selectionAutoFillGpuWiring.test.ts` 中的静态断言，并新增 `SelectionMaskGpu.test.ts` 覆盖：双局部选区切换零残影、空选区清零、R8 快路径与 `ImageData` 回退一致性、尺寸变更 `deferGpuResourceDestroy`。

#### 1.4 消除选区与工具状态的全量 Zustand 订阅（防止整棵 Canvas 树重渲染）
- **文件**：
  - `src/components/Canvas/useCursor.ts` (L500)
  - `src/components/Canvas/useSelectionHandler.ts` (L76–90)
  - `src/components/Canvas/canvasRuntime/useCanvasSelectionRuntime.ts` (L94)
  - `src/components/Canvas/canvasRuntime/useCanvasStoreViewportRuntime.ts` (L20–145)
- **改造**：全部改为精确单字段 selector（或 `useShallow`），Action 方法尽量在事件回调中通过 `useSelectionStore.getState()` 读取，严禁无参数 `useSelectionStore()` / `useToolStore()` 全量订阅。

#### 1.5 选区后台构建期间首笔缓冲不丢点保护（严禁超时偷跑漏墨）
- **文件**：`src/components/Canvas/useBrushRenderer.ts` (L440–445)、`src/components/Canvas/inputSession/pointerStrokeStart.ts`。
- **改造**：
  - 经过 1.1–1.3 后普通选区 5–15ms 内即就绪；针对超大半径羽化（如 100px 羽化）仍在后台构建时用户立刻落笔的极端情况：
  - 在 `pointerStrokeStart` 的 `runStrokeBootstrap` 中，若 `hasSelection && selectionMaskPending` 为真，订阅等待当前 `selectionMaskBuildId` 完成（或选区被取消），期间后续采样点自动缓冲在 `queuedPointSink` 中，待 mask 落地并同步到 GPU 后完整回放。
  - **两个边界必须单测覆盖**：
    1. **严禁设“超时后在 `selectionMaskPending === true` 下强行放行”**（否则要么在 `useBrushRenderer.ts:443` 仍被 `return` 吞点，要么导致笔迹漏出选区外）；
    2. **快速轻点短笔画（`pointerup` 早于 bootstrap 完成）**：确认 `pendingEndRef.current === true` 在 bootstrap 结束冲刷完缓冲点后能正常触发 `finishCurrentStroke`，不丢短点、不卡死绘画状态机。

#### Phase 1 验收标准
- 6000×6000 画布画 1000×1000 选区（及连续 `add` 第二块选区）后立刻画第一笔：
  - 主线程克隆耗时 **0ms**，`SelectionMaskGpu.update` 耗时 **< 3ms**；
  - Worker 构建耗时从 250–800ms 降至 **< 20ms**；
  - 首笔延迟与第二笔延迟差距 **< 5ms**，零丢点、零残影、零选区外漏墨；
  - 选区羽化、布尔加减交、反选、选区移动、图层 Alpha 选区（含两阶段蚂蚁线）、曲线/渐变/自由变换选区裁剪全部回归通过；
  - `pnpm verify:standard` 全绿。

---

### Phase 2（P0 · 止血与数据安全）：消除长笔画带宽爆炸、连笔卡顿与显存淘汰丢画隐患

**目标**：大幅降低每帧 GPU 带宽、解决连笔顿挫、修复多图层显存预算失真并补齐**零丢画**安全淘汰闭环。

#### 2.1 修复 `GpuLayerStore` 显存预算 Key 缺失 `layerId` + 补齐三步安全淘汰闭环（严禁裸开淘汰！）
- **文件**：`src/gpu/layers/GpuLayerStore.ts`、`src/gpu/layers/TileResidencyManager.ts`、`src/gpu/layers/GpuCanvasRenderer.ts`。
- **致命风险说明**：现有 `onEvict` 直接执行 `layer.delete(key); texture.destroy()`，且渲染时 `resolveLayerTileRef` 遇到缺失 Tile 直接返回全透明纹理。若只把 key 改成含 `layerId` 而不补齐保护，6000×6000 下 4 个图层超过 512 MB 默认预算即会触发淘汰，**把尚未回写 CPU 的脏 Tile 永久销毁，把已回写的旧图层变成透明空洞**！
- **必须同步落地的三步闭环**：
  1. **预算 Key 包含 `layerId`**：全局驻留 key 统一改为 `getResidencyKey(layerId, coord) => `${layerId}:${coord.x}_${coord.y}``（`registerTile`、`touch`、`release`、`removeLayer` 全部统一）。
  2. **未回写脏 Tile 禁淘汰（Pinning）+ 延迟销毁**：
     - `TileResidencyManager` 新增 `setPinned(key: string, pinned: boolean)`；`evictIfNeeded()` 跳过所有 `pinned === true` 的条目（若全为 pinned 无法压回预算，仅记录诊断计数，**绝不淘汰脏数据**）。
     - 凡处于 `pendingGpuCpuSyncTiles`（已由 GPU 写入但尚未完成 CPU 2D Canvas 同步）的 `(layerId, coord)` 必须处于 `pinned = true` 状态，待 `syncGpuLayerTilesToCpu` 落盘到 `layer.ctx` 后立即解除 pin。
     - `onEvict` 回调内必须改用 `deferGpuResourceDestroy(this.device, texture)`，严禁同步 `texture.destroy()`。
  3. **干净 Tile 淘汰标记与缺页按需重传（Demand Paging）**：
     - `GpuLayerStore` 维护 `evictedCleanTiles: Map<string, Set<string>>`（记录因预算被逐出、但像素已在 CPU 2D Canvas 落盘的 Tile key；在 `removeLayer` / `clear` / `resize` 时同步清理）。
     - `GpuCanvasRenderer` 在编码每帧可见图层（以及导出/变换/色彩效果采样）前，对本次需访问的可见图层与可见 Tile 检查：若 `layerStore.getTile(layerId, coord) === null` 且该 key 存在于 `evictedCleanTiles` 中，自动从对应 CPU 2D `layer.canvas` 调用 `uploadTileFromCanvas` 重新装入 GPU 并移出 `evictedCleanTiles`。
- **单测要求**：模拟 256 MB 预算下 4 个图层的连续绘画与淘汰，验证：① `getUsedBytes()` 精确等于驻留 Tile 数 × 单 Tile 字节；② 未同步脏 Tile 绝不被淘汰；③ 已同步干净 Tile 被淘汰后再次渲染时自动从 CPU Canvas 恢复，画面像素 0 丢失。

#### 2.2 Scratch Ping-Pong 改为局部 `batchBbox` 回写 + 安全局部清零
- **文件**：`src/gpu/resources/PingPongBuffer.ts`、`src/gpu/strokeAccumulator/primaryFlush.ts`、`src/gpu/strokeAccumulator/dualPost.ts`、`src/gpu/strokeAccumulator/postProcess.ts`、`src/gpu/strokeAccumulator/runtimeLifecycle.ts`、新建 `src/gpu/strokeAccumulator/batchWriteback.ts`。
- **改造**：
  1. **消除 `copyRect(host.dirtyRect)` 与双笔刷全图 `copySourceToDest()`**：
     - 保持 `accumTex`（原 `source`）始终为权威累积纹理，`scratchWorkTex`（原 `dest`）仅作单批 Compute 输出目标。
     - 每次 flush（主笔刷与 Dual Brush 次级笔刷一致）：计算本批带 `>= 4px` 安全边距的 `batchBbox`，Compute Shader 读 `accumTex`、写 `scratchWorkTex`（仅覆盖 `batchBbox`），随后 `encoder.copyTextureToTexture(scratchWorkTex[batchBbox] -> accumTex[batchBbox])`，**不再 swap 整图指针**。
     - 收益：6000×6000 长笔画每帧拷贝量从 **128–288 MB** 暴降为 **2–10 MB**（降低 20×–40×）；Dual Brush 彻底告别每 128 Dab 的 288 MB 全图拷贝。
  2. **落笔局部清零（严守 WebGPU Scissor 规范）**：
     - `GPUStrokeAccumulator` 记录上一笔实际污染过的 `lastStrokeDirtyRect`（首次初始化先清全图一次）；下一笔 `beginStroke` 时**仅清零 `lastStrokeDirtyRect`**。
     - **规范要求**：`PingPongBuffer.clearRect(encoder, rect)` 必须使用 `loadOp: 'load'`、`storeOp: 'store'`、`setScissorRect(rect)` 配合输出 `vec4(0.0)` 的无混合全屏 Quad 管线（**严禁使用会忽略 Scissor 的 `loadOp: 'clear'`**），同时对 `displayTexture` 与启用双笔刷时的 `dualMaskBuffer` / `dualBlendTexture` 执行同样的局部清零。
  3. **纯逐像素后处理收窄到本帧增量 `incrementalRect`**：
     - `computeWetEdge.wgsl`、`computeDualBlend.wgsl` 与 Stroke-level Pattern 均为无邻域依赖的纯逐像素运算；将每帧后处理调度矩形由整笔累计 `host.dirtyRect` 收窄为本帧主/次批次改动的并集 `incrementalRect`（外扩 `>= 4px` 并裁剪至画布边界）。
     - 补 CPU/GPU 像素一致测试：验证长笔画分多批 flush 开启 Wet Edge + Dual Brush + Stroke-level Pattern 后，与整图单次后处理结果 0 差异。

#### 2.3 消除连笔卡顿、无效清屏与后台 Readback 抢占
- **文件**：
  - `src/components/Canvas/useStrokeProcessor.ts` (L254–267, L596–599)
  - `src/gpu/strokeAccumulator/runtimeLifecycle.ts` (L172)
  - `src/gpu/strokeAccumulator/finalize.ts` (L35–48)
  - `src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts` (L287–328)
  - `src/gpu/layers/gpuCanvasRendererReadback.ts` (L57–113)
  - `src/gpu/resources/InstanceBuffer.ts` & `src/gpu/resources/TextureInstanceBuffer.ts`
- **改造**：
  1. **去掉每帧 6000×6000 2D 画布白清屏**：在 `useStrokeProcessor.ts` 中维护 `mainCanvasOverlayDirtyRef`，GPU 显示模式下仅当上帧画过 Shift 辅助线/调试框或本帧需绘制 overlay 时才调用 `ctx.clearRect`；`previewReadbackEnabled === false` 时跳过 `previewCtx.clearRect`。
  2. **去掉无预览 Readback 时的提笔 GPU 队列排空**：`prepareStrokeAccumulatorEnd` 中仅当 `args.isPreviewReadbackEnabled()` 为 `true` 时才 `await args.waitForSubmittedWork()`；GPU 显示直提路径靠同一 `GPUQueue` 提交顺序自然保序执行 `commitStroke`，消除抬笔跨进程等待阻塞下一笔。
  3. **后台 GPU→CPU 同步改为“空闲防抖 + 帧耗时预算让步 + 批量 Staging 池”**：
     - `schedulePendingGpuCpuSync` 改为抬笔后 **350–500ms 防抖定时器**（期间有新落笔立即取消并重置定时器）。
     - 分片回写时：将同批（如 2–4 个 Tile）合并到**单个 `GPUCommandEncoder` + 复用 Staging `GPUBuffer` 池 + 单次 `queue.submit` + `Promise.all(mapAsync)`**；在**发起分片前**及 **`await mapAsync` 返回后写 `putImageData` 前**双重检查 `isDrawingRef.current`（新笔画一旦开始立即停止后续 `putImageData` 让出主线程），且单帧 `putImageData` 累计耗时超过 `2ms` 即推迟剩余 Tile 到下一空闲帧。
     - **核对按需同步兜底**：确认所有在 350–500ms 防抖窗口内可能立刻读取 CPU 图层的入口（魔棒、`replaceSelectionFromLayerAlpha`、CPU History 回退、保存/导出等；注：吸管已走 `sampleGpuPixelColor` 直读路径）均已显式 `await syncGpuLayerToCpu` / `syncAllPendingGpuLayersToCpu`，确保零陈旧像素 Bug。
  4. **抬笔缩略图异步防抖**：`updateThumbnail(activeLayerId)` 改为抬笔后防抖（400ms，与后台同步联动），不阻塞抬笔帧。
  5. **移除废弃 Vertex Buffer 冗余上传**：`InstanceBuffer.flush()` / `TextureInstanceBuffer.flush()` 不再对未使用的 Vertex `GPUBuffer` 调用 `queue.writeBuffer()`，并复用导出数组降低 GC。

#### Phase 2 验收标准
- S2 场景下长笔画每帧 Scratch 拷贝字节数下降 **≥ 90%**；
- S3 场景（40ms 间隔连笔）下 `prepareEndStrokeWaitMs` 趋近 0ms，绘制期间 0 次后台 Readback 抢占主线程；
- S4 & S5 场景下显存预算统计误差为 0，低预算淘汰与停笔即刻提选区/撤销像素 100% 无损；
- `pnpm verify:standard` 与后处理 CPU-GPU 一致性测试全绿。

---

### Phase 3（P0/P1 · 中低端显卡帧率倍增）：视口 Tile 裁剪先行 + 图层合成双侧缓存 + 单次 Swapchain Pass

**目标**：在不动 DOM 结构的前提下先行引入**视口可见 Tile 裁剪**，将 6000×6000 5 图层下的每帧 RenderPass 数从 ~1,008 次压降到 **< 15–25 次**，且三类 Tile 合成缓存仅占用可见视口显存（~20–70 MB，而非全图 432 MB）。

#### 实现要点（拆分新建 `src/gpu/layers/gpuCanvasRendererDisplayPass.ts` 与 `src/gpu/layers/gpuBindGroupCache.ts`，严禁膨胀 `GpuCanvasRenderer.ts`）
1. **视口可见 Tile 裁剪先行（Viewport Tile Culling，避免全图缓存吃掉 432 MB VRAM）**：
   - 由前端视口状态（`offsetX / offsetY / scale / containerWidth / containerHeight`）计算当前屏幕可见的文档空间矩形 `visibleDocRect` 传入 `GpuCanvasRenderer`（当 `surfaceMode === 'skysphere3d'` 或启用 Tiling Preview 需要视口内多宫格映射时，按实际可见文档包围盒求交集/全集）。
   - 每帧仅对与 `visibleDocRect` 相交的 `activeVisibleTiles`（100%–200% 缩放下通常仅 6–20 个 Tile，而非全图 144 个）执行图层合成、缓存构建与显示绘制！
   - 所有合成缓存（`belowCacheTiles`、`aboveCacheTiles`、`composedTileCache`）统一接入容量上限（例如最多保留 48–64 个最近访问 Tile，淘汰时经 `deferGpuResourceDestroy` 释放），防止平移浏览大画布时缓存无限增长压垮 4 GB 显存设备。
2. **新增 `aboveCacheTiles`（严格限定纯 `normal` 混合模式段）**：
   - 将当前激活图层上方连续可见图层预合成为按 Tile 缓存的 `aboveCacheTiles`（由 `buildAboveCacheSignature` 校验图层 ID / revision / contentGeneration / opacity / blendMode）。
   - **数学等价性铁律**：Porter-Duff `source-over` 在 `blendMode === 'normal'`（`blend_mode == 0u`，含任意 `opacity < 100`）下严格满足结合律 `(B over (A over X)) == ((B over A) over X)`；但**必须显式排除 `'dissolve'`（溶解，`blend_mode == 1u`）以及所有非 `normal` 混合模式**（`dissolve` 在 `tileLayerBlend.wgsl` 中对 `src_alpha` 施加非线性噪声抖动，预合并数学不等价！）。若上方含 `'dissolve'` 或其他混合模式层，则仅对最顶层连续 `'normal'` 段缓存或保留逐层混合，确保 100% Photoshop 语义一致。
3. **脏 Tile 跳过 Scratch 合成 + `composedTileCache` + 合并单次 Swapchain RenderPass**：
   - `renderLayerStackFrame` 接收当前帧 `scratchDirtyRect?: Rect | null`（及存在有效选区时的 `selectionBounds`）。
   - **精确跳过条件**：当活跃层无 Gradient / Curves / Transform 预览，且（`scratchView === null` 或 `tileRect` 与 `scratchDirtyRect` 不相交，或**当前存在激活选区 `hasActiveSelectionMask === true` 且 `selectionBounds` 与 `tileRect` 不相交**——注意无选区绑定 `1×1 whiteMaskView` 时绝不可跳过！）时，跳过 `renderCompositePass`，直接使用活跃层原 Tile 视图。
   - 为可见 Tile 维护合成后的最终结果缓存 `composedTileCache`（512×512 `rgba8unorm`）：绘画期间，未与本帧新旧 `scratchDirtyRect` 并集相交的可见 Tile **0 次离屏合成 Pass**，直接复用 `composedTileCache`；所有脏可见 Tile 离屏更新完毕后，**统一只开 1 次 `encoder.beginRenderPass(canvasView)`**，在单个 Swapchain Pass 内循环绘制所有可见 Tile（144 次 Swapchain Pass → **1 次**！）。
4. **固定 `scratchView` 引用 + Uniform 批量上传 + BindGroup 缓存**：
   - **修复 0% 命中陷阱**：消除 `GpuCanvasRenderer.ts:839` 每帧调用 `scratchTexture.createView()` 的写法！在 `PingPongBuffer` / `GPUStrokeAccumulator` 侧为每张输出纹理持久缓存稳定的 `GPUTextureView`（或在 `GpuCanvasRenderer` 用 `WeakMap<GPUTexture, GPUTextureView>` 获取稳定 View）。
   - 在 `gpuCanvasRendererUniforms.ts` 中将整帧所有 Tile 的 Uniform 暂存于 CPU `ArrayBuffer`，在提交前 **1 次 `device.queue.writeBuffer`** 批量写入；`layerBlendBindGroupLayout` 同步开启 `hasDynamicOffset: true`，基于稳定 `GPUTextureView` 组合做 `WeakMap` BindGroup 缓存，使连续刷画期间每帧 `createBindGroup` 次数趋近 0。

#### Phase 3 验收标准
- 6000×6000 5 图层实时绘画时，每帧提交的 RenderPass 数从 ~1,008 降至 **< 25**（放大至 100%+ 时 **< 10**）；
- 连续刷画期间每帧 `createBindGroup` 次数趋近 0，三套合成缓存总显存受控在预算上限内；
- 图层切换、改透明度、改 27 种混合模式（含 `normal` 与 `dissolve` 对照）、Gradient/Curves/FreeTransform/Tiling Preview 视觉回归 100% 一致；
- `pnpm verify:standard` 全绿。

---

### Phase 4（P1 · 彻底解耦 Swapchain 显存与文档面积）：视口物理分辨率 Swapchain + 3D 球面离屏源解耦

**目标**：消灭 6000×6000～10000×10000 下高达 **288–1200 MB** 的巨型 WebGPU Swapchain 缓冲，使显示显存恒定锁定在**窗口物理像素级（≤ 30 MB）**，同时完整保护 3D 球面绘画（`SkyspherePreviewSurface`）与所有 DOM Overlay 像素对齐。

#### 实现要点
1. **Swapchain 尺寸锁定为可见容器物理像素**：
   - 将 `CanvasSurface.tsx` 中的 `<canvas className="gpu-canvas">` 移至与 `SelectionOverlay` 同级（覆盖 `.canvas-container`，CSS `width: 100%; height: 100%`），通过 `ResizeObserver` 同步其像素尺寸为 `Math.round(rect.width * dpr) × Math.round(rect.height * dpr)`（1080p 窗口仅 8.3 MB，省去 94% Swapchain 显存）。
   - `GpuCanvasRenderer` 新增 `setViewportTransform({ offsetX, offsetY, displayScale, dpr, viewportWidth, viewportHeight })`；平移/缩放时直接复用 Phase 3 的 `composedTileCache` 跑 1 次单 Pass 屏幕重绘即可，无需重合成图层。
2. **独立视口显示 Shader + 缩放滤波优化**：
   - 新增 `src/gpu/shaders/tileViewportDisplay.wgsl`（保持 `commitPipeline` 使用的 `tileComposite.wgsl` 不变）：
     - Vertex Shader 按文档 Tile 在屏幕空间的投影坐标生成矩形；
     - Fragment Shader 在缩小查看（`< 100%`）时使用 `linear` sampler 平滑采样 `composedTileCache`（消除现行 `textureLoad` 缩小锯齿），在放大画像素（`>= 200%`）时切换 `nearest` sampler 保持清晰像素边界；
     - Tiling Preview（9 宫格 / PanoramaX）直接在视口 Swapchain 内绘制落入屏幕的平铺实例，**彻底解除旧架构 18000×18000 Swapchain 超出 `maxTextureDimension2D` 无法开启平铺预览的限制**。
3. **3D 球面绘画预览（`SkyspherePreviewSurface`）全景源解耦（必做防坏项！）**：
   - **风险点**：`SkyspherePreviewSurface.tsx`（L56–80）目前直接把 `gpuCanvasRef.current` 当作完整的 2:1 等距柱状全景源贴图传给 `SkysphereMeshPreviewRenderer` 和 CPU fallback。一旦 `gpu-canvas` 改为窗口视口尺寸且只画局部视口，3D 球面贴图会立即错乱！
   - **解耦方案**：当 `surfaceMode === 'skysphere3d'` 时，由 `GpuCanvasRenderer` 维护或按需渲染一张独立的离屏全景预览源（例如同设备共享的等距柱状离屏 `GPUTexture` / 固定上限如 4096×2048 的离屏 `<canvas>`，仅重绘本帧脏 Tile 对应的全景区域），供 `SkyspherePreviewSurface` 直接采样，彻底切断 3D 球面预览对 2D 视口 `gpu-canvas` DOM 尺寸的依赖。
4. **必须核对并补齐测试的联动模块**：
   - 指针输入坐标转换 `eventToCanvasPoint`（确认基于容器 rect + 视口逆变换或逻辑布局基准，不依赖 `gpu-canvas` 自身像素宽高）；
   - `SelectionOverlay`、`TransformOverlay`、`StrokeSplineOverlay`、`canvas-checkerboard` 在不同 DPR（1.0 / 1.25 / 1.5 / 2.0）与不同缩放（0.2× / 1× / 4×）下的 1px 级对齐；
   - E2E 测试中若有直接读取 `.gpu-canvas` 像素尺寸的断言同步迁移至导出接口或视口断言（`useGlobalExports` 已走 `readbackFlattenedExport`，不受 Swapchain 视口化影响）。

#### Phase 4 验收标准
- 6000×6000 与 10000×10000 画布下，WebGPU Swapchain 显存恒定 ≤ 30 MB（2K/4K 窗口），且大画布可正常开启 Tiling Preview；
- 平移、滚轮缩放、选区蚂蚁线、自由变换控制框与画布像素无 1px 偏移抖动；
- 开启 `skysphere3d` 球面绘画模式时，球面贴图预览与落笔位置 100% 正常；
- `pnpm verify:standard` 与 Playwright 视觉冒烟测试全绿。

---

### Phase 5（P1 · 大笔刷内核加速）：Compute Shader Tile 分桶裁剪 + 硬件采样与 Mipmap 精度保护

**目标**：显著降低 500–1500px 大笔刷（尤其纹理笔刷与快速划动多 Dab 场景）的 GPU ALU 与纹理带宽，让核显/中端显卡也能 60+ FPS 流畅挥毫。

#### 实现要点
1. **纹理笔刷 Shader 预计算与 Mipmap `textureSampleLevel` 加速（含扁笔刷与贴边笔尖精度保护）**：
   - 文件：`src/gpu/resources/TextureAtlas.ts`、`src/gpu/pipeline/ComputeTextureBrushPipeline.ts`、`src/gpu/shaders/computeTextureBrush.wgsl`，并对称更新双笔刷纹理路径（`ComputeDualTextureMaskPipeline.ts` / `computeDualTextureMask.wgsl`）。
   - **CPU 预计算消除逐像素三角函数**：将 `TextureDabData` 扩展为 16 floats（64B 对齐），在 CPU 端预计算 `angle_cos`、`angle_sin`、`half_width`、`half_height`、`inv_half_width`、`inv_half_height`、`effective_radius`，彻底消除像素内层循环中的 `cos`/`sin` 与除法。
   - **Mipmap 生成与硬件 `textureSampleLevel` 采样**：
     - `TextureAtlas` 上传笔刷纹理时通过轻量 2×2 下采样管线生成 Mipmap 链（注意处理 ABR 常见的**奇数/非 2 次幂 NPOT 尺寸**如 `337×511` 的边界能量对齐），并在 Compute Shader 中改用 `textureSampleLevel(brush_texture, brush_sampler, uv, lod)` 替代 4 次手写 `textureLoad` 双线性插值。
     - **防坑 1（扁平笔尖各向异性 LOD 模糊）**：当 `dab.roundness < 1` 时短轴被大幅压缩，若 `lod` 取长短轴 `max` 会导致长轴纹理细节严重糊化！**必须取两轴缩放比的 `min` 并施加轻微负向偏移保锐度**：
       `lod = select(0.0, max(0.0, log2(min(tex_w / max(1.0, 2.0 * half_w), tex_h / max(1.0, 2.0 * half_h))) - 0.5), min_ratio >= 1.5)`（放大或接近 1:1 时强制 `lod = 0.0`，与原手写双线性严格一致）。
     - **防坑 2（贴边非零 ABR 笔尖边缘光晕）**：部分方形/裁切 ABR 笔尖边缘纹素非 0，在高阶 Mip + `clamp-to-edge` 下容易在 `uv` 贴近 `0/1` 处产生微小边缘溢色，需在 Mip 下采样或边缘衰减处核对 `__gpuM4ParityGate` 一致性门禁，确保误差在阈值内。
2. **128×128 Tile-based Dab Culling（消除大笔刷空转遍历）**：
   - 新建模块 `src/gpu/pipeline/computeDabTileBinning.ts`（同时服务参数笔刷与纹理笔刷）。
   - 当本批 `bboxPixels > 256 * 256` 且 `dabs.length > 8` 时，CPU 在把 `bbox` 划分为 **128×128 Tile** 的同时，预计算与每个 Tile 包围盒相交的 Dab 索引列表（写入紧凑 `tileDabIndicesBuffer` + 每 Tile `{ offset, count }`）；Compute Shader 每个 Workgroup 仅合作加载覆盖当前 128×128 Tile 的 Dab 子集（通常仅 2–10 个而非全部 64 个）。
   - 当 `dabs.length <= 8` 或小笔刷小 bbox 时直接走现有直通快路径，零额外 CPU 开销。
3. **无重建开销的自适应渲染缩放升级**：
   - 优化 `gpuRenderScaleMode: 'auto'`：按预分配全尺寸 Scratch 的局部逻辑子区读写，切换缩放档位时**绝不在起笔瞬间销毁重建整张 `rgba16float` 纹理**，消除动态降采样切换顿挫。

#### Phase 5 验收标准
- 800px–1500px 纹理笔刷与参数笔刷快速长划，GPU Compute 耗时降低 **40%–70%**；
- 扁平笔尖（`roundness = 0.15`）、贴边方形 ABR 笔尖、小尺寸高斯过渡笔尖均通过笔刷像素一致性门禁（`__gpuM4ParityGate` / 纹理笔刷单测）；
- `pnpm verify:standard` 全绿。

---

### Phase 6（P2 · 8K–16K+ 超大画布与极低配显存架构演进，按需排期）

**目标**：面向 8000×8000～16000×16000 超大画布多图层重度绘画与 4 GB 共享内存入门设备，彻底消灭全画布级常驻纹理与 2D Canvas。

1. **稀疏分块 Scratch（Sparse Tile Scratch）**：
   - 以 512×512 按需分配的稀疏 Tile 池替代 `GPUStrokeAccumulator` 内部的全画布 `PingPongBuffer`、`dualMaskBuffer`、`dualBlendTexture`。
   - 收益：单笔常驻显存从 576 MB–1.44 GB 降至几十 MB，并天然突破旧核显 `maxTextureDimension2D = 8192` 对画布尺寸的硬限制。
2. **Bounded Selection Mask Texture（选区 GPU 纹理与 CPU 真值全面按 `bounds` 局部存储）**：
   - 将 `SelectionMaskGpu` 的纹理尺寸从 `documentWidth × documentHeight` 缩小为 `bounds.width × bounds.height`，向 5 个消费着色器（`tileComposite.wgsl`、`tileCurvesComposite.wgsl`、`tileGradientComposite.wgsl`、`tileSelectionFillComposite.wgsl`、`tileTransformComposite.wgsl`）传入 `selection_origin` 与 `has_selection_bounds` 标记（无选区绑定 `1×1 whiteMaskView` 时走全 `1.0` 快路径，有选区时在 `bounds` 外直接返回 `0.0`），并同步更新 3 个 `?raw` Shader 静态测试。
   - 同步将 CPU `SelectionStore` 真值由全画布 RGBA `ImageData`（6000×6000 = 144 MB，16000×16000 = 1.02 GB）演进为紧凑局部 `Bounds + Uint8Array` R8 Mask。
3. **延迟实例化 CPU 2D Layer Canvas**：
   - 在 GPU-First 模式下，`LayerRenderer.createLayer()` 不立即分配全画布 2D `<canvas>`（144 MB/层），改为仅在发生 GPU Tile 淘汰落盘、导出/保存或触发纯 CPU 工具时按需创建或改为分块 CPU 备份缓冲。

---

## 4. 风险与回滚矩阵

| Phase | 主要风险 | 预防与回滚手段 |
| :--- | :--- | :--- |
| **Phase 1** | 误用 `loadOp: 'clear'` 清全图；常驻 Worker 在两阶段 `outlineReady` 期间报互斥异常；工具会话恢复漏传 `bounds` 退回 36MB 上传；`waitForSelectionMaskBuild` 在短促轻点时吞点或漏墨 | 局部清零强制用预分配零缓冲 `writeTexture`；移除 Worker 互斥 `throw` 改按 `requestId` 路由；抽取唯一 `syncStoreSelectionMaskToGpu` 覆盖全部工具恢复点；严禁超时偷跑并补短点 `pointerup` 单测 |
| **Phase 2** | **修好 `layerId` 预算 key 后触发淘汰导致未同步脏 Tile 永久丢画或干净 Tile 变透明空洞**；`PingPongBuffer` 局部清零误用 `loadOp: 'clear'`；`mapAsync` 返回时撞上新笔画起笔 | **强制绑定“脏 Tile Pin 禁淘汰 + `deferGpuResourceDestroy` + 缺页从 CPU Canvas 自动重传”三步闭环**；`PingPongBuffer.clearRect` 强制走 `loadOp: 'load' + Scissor Quad`；`mapAsync` 前后双检 `isDrawingRef` 并限单帧 `putImageData <= 2ms` |
| **Phase 3** | `scratchTexture.createView()` 每帧新建导致 `WeakMap` 缓存 0% 命中；`aboveCacheTiles` 误合并 `'dissolve'` 模式导致噪点混合失真；全图缓存撑爆低配显存 | 在 `PingPongBuffer` 缓存稳定 `GPUTextureView`；`aboveCacheTiles` 严格限定 `blendMode === 'normal'`（显式排除 `'dissolve'`）；先行启用 `visibleDocRect` 裁剪并对三套 Tile 缓存加 LRU 上限 |
| **Phase 4** | **`gpu-canvas` 视口化后破坏 `SkyspherePreviewSurface` 3D 球面贴图源**；DOM Overlay（蚂蚁线/变换框/光标）在非整数 DPR 下出现 1px 偏移 | **为 `skysphere3d` 模式提供独立离屏全景预览源**；核对全部 `gpuCanvasRef` 消费者；补充多 DPR（1.0/1.25/1.5/2.0）× 多缩放档位对齐测试 |
| **Phase 5** | 扁平笔尖（小 `roundness`）因 `max` 轴 LOD 变糊；贴边非零 ABR 笔尖在高阶 Mip + `clamp-to-edge` 下产生边缘光晕卡住一致性门禁；Tile 分桶索引越界 | LOD 取长短轴 `min` + `-0.5` 偏移且近 1:1 锁 `lod = 0`；处理奇数 NPOT 下采样并跑通 `__gpuM4ParityGate`；保留 `dabs.length <= 8` 直通快路径与索引断言 |

---

## 5. 实测验收记录（Phase 0 → Phase 6 已全部落地并通过 `pnpm verify:strict`）

基线与各阶段实机 WebGPU 基准文件位于 `debug_output/large-canvas-perf-before-phase1.json` ～ `debug_output/large-canvas-perf-after-phase6b.json`：

| 核心痛点 / 指标 | 优化前（BEFORE） | 优化后（AFTER Phase 6） | 收益幅度 |
| :--- | ---: | ---: | :--- |
| **6K 选区后台构建耗时（新建 1000×1000）** | `1,340.5 ms` | **`4.8 ms`** | **-99.6%（279× 提速）** |
| **6K 布尔加选主线程克隆耗时 / 拷贝量** | `200.5 ms` / `144 MB` | **`0 ~ 0.6 ms` / `0 B`** | **100% 消除主线程 144MB 克隆** |
| **选区 GPU 纹理 & CPU 真值（16K 画布 1K 选区）** | `256 MB`（>8192 报错）+ `1.02 GB` RGBA | **`1 MB` 有界 R8 纹理 + `1 MB` 紧凑 R8** | **-99.6% ~ -99.9%（全选 `0 B`）** |
| **主线程选区 GPU 上传耗时 / 传输量** | `62.9 ~ 77.5 ms` / `36.86 MB` | **`0.3 ~ 0.4 ms` / `1.02 MB`** | **-99.5%（~200× 提速）** |
| **羽化选区构建期立即落第一笔** | 吞点（着墨 `0 px`） | **缓冲回放（`6,748 px`，漏墨 `0 px`）** | **根治首笔断触与漏墨** |
| **6K 5 图层 800px 长笔画每帧 RenderPass 数** | `858.8 ~ 880.0 次/帧` | **`3.93 ~ 5.59 次/帧`** | **-99.4%（~190× 降幅）** |
| **6K 5 图层长笔画每帧 `createBindGroup` 数** | `858.8 ~ 880.0 次/帧` | **稳态 `0 次/帧`** | **-99.9%** |
| **快速连笔后台 Readback 阻塞 / 提笔等待** | `124 次 / 634.4 ms` / `88.0 ms` | **`0 次 / 0 ms` / `6.7 ms`** | **消除连笔抢占卡顿** |
| **多图层显存统计误差 / 紧预算淘汰丢画** | 漏计 `755 MB` | **`0 B` 误差 / `0` 丢像素** | **三步零丢画闭环通过** |
| **WebGPU 显示 Swapchain 显存（三缓冲）** | `411.99 MB`（`6000×6000`） | **`11.13 MB`（1× DPR）/ `25.05 MB`（1.5× DPR）** | **-93.9% ~ -97.3%** |
| **64×1000px 参数 / 纹理笔刷纯 GPU 内核耗时** | `2.44 ms` / `2.36 ms` | **`0.70 ms` / `0.59 ms`** | **-71.0% / -75.0%** |
| **笔刷常驻 Scratch 显存（6K / 16K 画布）** | `1.37 GiB` / `9.77 GiB`（>8192 失败） | **初始 `2 MiB` / 温池上限 `98 MiB`（最大纹理 `512px`）** | **-93% ~ -99.98%（解锁 16K+ 核显绘画）** |
| **初始 CPU 2D 图层与合成画布内存（10K×10K 5 层）** | `2.80 GB`（立即分配 7 张全尺寸 2D 画布） | **初始 `0 B`（按需惰性实例化）** | **-100% 空层预占内存** |
| **16000×16000 跨 8192 边界 800px 绘画首帧延迟** | 硬件超限无法创建纹理 | **`15.7 ms`（跨 512 边界误差 `0`，M4 门禁 `5/5 PASS`）** | **16K 超大画布满帧可画** |
| **全仓门禁 `pnpm verify:strict`（含 Rust clippy）** | — | **退出码 0（339 文件 / 2,111 单测全绿）** | **0 错误，核心大文件大幅瘦身** |
