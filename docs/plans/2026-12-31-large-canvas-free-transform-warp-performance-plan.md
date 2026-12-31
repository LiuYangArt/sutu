# Sutu 大画布下选区 Free Transform / Warp 性能优化评估与实施方案

> 日期 2026-12-31
>
> 范围为 6000×6000 及以上画布的选区、整层变换与 Warp，覆盖进入、拖拽、应用、取消、撤销和重做。
>
> 保持手势、快捷键、Move ↔ Transform 浮动会话、最终像素和选区语义。本文是源码审查后的实施计划，尚无本轮实机基准。

前置资料见[大画布选区与低端 GPU 计划](2026-12-30-large-canvas-selection-and-low-end-gpu-performance-plan.md)、[Warp 优化设计](../design/2026-07-10-warp-transform-performance-optimization.md)和[浮动编辑会话约束](2026-07-16-free-transform-floating-edit-session-refactor.md)。

## 1. 结论与优先级

**先消除紧凑蒙版展开和重复上传，再接入只读 GPU 预览与可撤销的提交。** 单层、有选区、无 Move 交接是首批目标。整层变换需要精确内容边界，单独验收。Warp 网格替换以分段计时和像素回归为准。

| 优先级 | 影响实施的关键问题 | 处理方式 |
| --- | --- | --- |
| P0 | 旧路径在采样前将选区乘入源像素。直接套用 Move 标志会改变羽化边缘，且每个 Warp cell 的分桶都会扩到原选区。 | 预先生成局部已遮罩源，原位置挖空与目标分桶分开处理。 |
| P0 | GPU 预览缺少 CPU 原图后，旧提交、取消、共享浮层和撤销失败分支仍依赖原图。 | 先提供兼容提交，再切换历史。历史能力在写像素前确定，失败时恢复同一事务。 |
| P0 | 后台回写与下一次编辑、撤销、导出可能重叠。 | 先验证数据版本、按需同步和共享浮层，再取消前台图层回读。 |
| P1 | Mesh 会改变边界覆盖，且 GPU 图像合成与选区重叠规则不同。 | 保留旧 cell 路径作对照和回退，分开验证图像与精确蒙版。 |

### 1.1 可以从源码计算的规模

- 6000×6000 的 RGBA8 为 144 MB，紧密 R8 为 36 MB。R8 按 256 字节对齐行距时，上传暂存区为 6144 × 6000 = 36.864 MB。1000×1000 的 RGBA8 为 4 MB，紧密 R8 为 1 MB。以上均为单份数据量，不能相加当作实测峰值。
- `canvasRuntime/shared.ts` 当前为 512×512、`rgba8unorm`。每个完整 Tile 快照 1 MiB，预算按去重 Tile 数 × `getBytesPerTileSnapshot()` × 2 预估。1000×1000 的轴对齐矩形按位置覆盖 4–9 块，等大且不重叠的源、目标最多合计 18 块，双份预算可达 36 MiB，另计选区和临时纹理。全幅 12×12 块双份预算 288 MiB，可能超过 256 MiB 的最低历史预算。
- 旧 CPU 历史每层保留前后两张全图时为 288 MB，随历史条目释放。分配、保留量、GPU 驻留量和交互耗时分别测量。现有证据不能判断 CPU、GPU 或同步等待各占多少。

## 2. 现状与代码依据

下文中 `freeTransform/`、`canvasRuntime/` 等相对 `src/components/Canvas/`，GPU 渲染文件位于 `src/gpu/layers/`，着色器位于 `src/gpu/shaders/`。定位以函数名为准。

### 2.1 进入与预览

| 入口 | 已确认的行为 | 优化边界 |
| --- | --- | --- |
| `useCanvasFreeTransformRuntime.syncPendingGpuTargetsBeforeOpen` | 只等待有待同步 Tile 的目标，Move 持有浮层时跳过。`openSession` 在 GPU 显示未启用时拒绝进入。 | 保持现有可用性。这里的 CPU 回退指 GPU 显示可用、变换管线不可用等已有路径。 |
| `freeTransformTargetUtils.resolveEditableTargets`、`useFreeTransformSessionController.openSession` | 读取每个可编辑目标整图。有选区且无交接时，`splitImageBySelectionMask` 再建两张全图，局部浮层另行提取。无选区时扫描各层非零 Alpha 的并集。 | 多层和 CPU 仍依赖这些图像。GPU 独立源必须连同恢复、回退路径一起接入。 |
| `freeTransformSessionUtils`、`freeTransformImageUtils` | 矩形判定、二值化、边界扫描、图层拆分和浮层提取均可能访问 `mask.data`。`cloneSelectionSnapshot` 也会克隆 RGBA。 | 只改二值化或复用路径包围盒都无法保证紧凑性和精确边界。 |
| `useFreeTransformPreviewController.resolveGpuTransformLayerPayload` | 非交接路径准备 `gpuBaseCanvas`，无选区还要克隆并清空源矩形。交接保留 Move 已处理的底图。 | 旧预览可把挖空底图写入 GPU 图层。此时截取 GPU Before 会得到错误的原图。 |

### 2.2 应用与历史

- `commitSession` 在无变化判断前就可能构造 CPU 48×48 网格。`commitGpuTransformWithReadback` 合并底图、交接原位置和实际渲染 Tile，等待回写后再做后续处理。等待会延迟完成，需与主线程执行时间分开统计。
- 除提前返回等分支外，`collectHistoryLayers` 读取并克隆结果，`history.ts` 的 `pushTransform` 又克隆前后图，交接路径也可能经过这里。`hasAnyPixelDifference` 只对预期变化的单层 GPU 提交执行，遇到首个差异即返回，最坏比较 1.44 亿字节。它还承担“报告成功但没有写入”的回退检测。
- `GpuCanvasRenderer.transformSelectionMask` 目前调用 CPU 的 `transformSelectionMaskByCells`，按 cell 栅格化到整幅 ImageData，随后 `maskBounds` 全图扫描。`selection.ts` 负责异步重建轮廓，`selectionMaskWorkerClient.ts` 已支持克隆并传输紧凑 R8，普通 ImageData 才走 RGBA。
- 非交接单层且提交后仍有选区时，会重建共享浮层。`useFreeTransformTool.test.ts` 已验证其存在及与结果层的像素一致性。缩略图更新也在提交链路内，具体成本需测量。

### 2.3 拖拽与 Warp

- `useCanvasGpuTransformPipeline` 每次预览调用 `setSelectionMask`。`SelectionMaskGpu.update` 已能识别内嵌 compact、全选和空选区，但普通无边界 RGBA 可能走全图上传。非交接还会同步底图 Tile。`useCanvasGpuSyncRuntime.compositeAndRender` 有另一条重绘入口，两处均可清 2D 画布。
- `transformGpuBridge.resolveWarpPreviewSubdivisions` 默认预览上限 28，贝塞尔手柄拖拽上限 22。GPU 提交按曲率取 `round([48,56,64] / √2)`，即每轴 34、40、45，最多 4050 个候选三角形。CPU 提交的 48×48 才对应 4608 个。显式指定细分时另计。
- `buildWarpMesh` 创建顶点和三角形对象，GPU 桥再从顶点建立 cell 逆变换。`renderTransformCompositePass` 按 Tile 筛选，单 cell 直绘，多 cell 批写 uniform、逐 cell 采样后统一合成。28×28 对应 1568 个候选三角形，跨 Tile 会重复计入。实际 draw 数按各 Tile 渲染队列统计。
- `useFreeTransformHistoryController.applySnapshot` 在拖拽中复制撤销栈并调用 `setSession`。`handlePointerUp` 先应用快照再恢复细分上限并排一次 GPU 预览。React 实际提交次数、重复预览次数和轮廓开销需分别测量。

## 3. 核心架构决策

### A. 单层预览只读，按源类型处理

| 场景 | 源与底图 | 取消与提交 |
| --- | --- | --- |
| 普通选区 | GPU 原层保持完整，局部源按有效蒙版预处理，预览在临时目标上挖空原位置并叠加结果。 | 取消释放自有源并重绘。仅提交时写图层。 |
| 整层 | 以非零 Alpha 精确边界采集，原内容区域的合成底图为透明。 | 提交覆盖原内容与目标，移出画布也要清掉原内容。 |
| Move 交接 | 沿用 `FloatingSelectionTransformHandoff` 的当前坐标、借用源或已有 Canvas、`preserveExistingBase`，保持 Move 已挖好的洞。 | 取消或失败交还同一会话。应用沿用原历史与选区，包含 `originalSourceBounds`。即使 Transform 几何没变，仍需完成 Move。 |

**采样顺序。** 对照 `createLocalFloatingSelectionOwner` 与 `tileTransformComposite.wgsl`。旧路径先逐源像素计算 `round(A × M / 255)`，再对已遮罩源做预乘双线性插值。直接使用 `sampleSelectionMaskAtSource` 会在插值后才乘单点蒙版，旋转或羽化时可能混入选区外颜色。普通选区首选一次 GPU 局部预遮罩，校准 8 位量化、透明像素和颜色往返，贴图阶段关闭二次乘蒙版。挖空另按原文档坐标读取 M，保留 `sourceEdgePaddingPx`、`clampSourceSamplingToBounds` 与硬边规则。恒等预览直接显示原层，避免半透明像素拆开再叠加导致变淡。交接维持原采样约定。

**分桶与写入。** `bucketTransformCellsByTiles` 和 `renderTransformCompositePass` 目前在 `moveSourceSelectionAndHole` 开启时将每个 cell 扩到整个源区。普通变换新增独立处理，保持 Move 旧行为。按目标 cell 分桶，另算源区 Tile，预览及提交共享同一份覆盖计划。

- 仅源区执行一次挖空或整层清除。现有空 `candidateCells` 会早退，需要独立入口或有效覆盖几何，单设 `skipDestinationPaste` 不足以触发绘制。
- 仅目标区保留原底图并贴入。源、目标同块时先处理完整源覆盖，再叠加所有目标 cell，不能只处理目标的 scissor，也不能对一个像素重复挖空。
- Tile 集合取并集，避免远距离移动时把中间空带记入历史。计入采样边距、Warp 外扩和画布裁剪，区分上帧预览需刷新的区域与最终写入区域。部分覆盖先保留未改像素，`loadOp: 'clear'` 仅用于可整张清空的附件。

### B. 选区变形先局部化，再评估 GPU

提交后的精确选区以 `transformSelectionMaskByCells` 为 GPU 提交路径的对照。先实现直接读取 compact 的局部 CPU 版本，沿用源矩形半开区间、整数像素中心、`pointInQuad`、逆映射、文档边缘夹取和双线性 Alpha。紧凑矩形外且文档内按 0 采样。重叠时先对各次采样结果取整，再取 **最大 Alpha**，图像仍按原顺序做 source-over。CPU 图像回退的选区算法另与原 Projective/Warp 实现对比。

若局部 CPU 仍超预算，再引入 `gpuSelectionMaskTransform.ts`。复用本次提交几何，独立计算蒙版，不能依赖 Phase 4。使用原分辨率 R8，处理全选、空选、局部原点及尺寸。`SelectionMaskGpu` 可能为显示缩小纹理，需核对逻辑尺寸与实际尺寸。不一致时从精确 compact 分块或走局部 CPU。禁止降采样写回选区。

### C. Warp Mesh 作为可关闭的实验

保留 Projective 的逆单应映射和旧 Warp cell 路径。新网格先验证非折叠 Warp，按 Tile 一次 `drawIndexed` 采样、一次合成。硬件边覆盖与 `CELL_CLIP_EPSILON` 存在差异，半像素偏移只能对齐采样中心。未通过覆盖与颜色对照的场景继续走旧路径。具体步骤见 Phase 4。

## 4. 分阶段实施与验收

### Phase 0 · 建立可复现基准

1. 独立启用轻量计时，复用 `transformGpuDiag.ts` 的事件结构。计时期间禁用 `summarizeAlphaSource`、`summarizeCanvasAlpha` 等读像素统计，避免诊断本身展开蒙版或调用全画布 `getImageData`。像素对照在另一轮执行。
2. 固定应用构建、GPU/驱动、运行环境、刷新率、缩放、视口、图层内容、Tile 对齐位置、输入轨迹与开关。记录实际走的路径、回退原因及样本数。冷启动单列，同一设备每例预热后至少 20 次，报告中位数、P95 和异常帧。拖拽每轮持续至少 3 秒。
3. `openTotalMs` 从打开请求算到首个正确预览，`commitTotalMs` 从应用请求算到历史与选区就绪且能接受下一操作，另记后台回写完成时间。`dragFrameP95` 取连续帧时间差的第 95 百分位。记录主线程执行与等待、帧间隔、几何构建、React 提交、实际蒙版上传次数 `selectionUploadCount` 与字节数、底图上传块数 `baseTileSyncCount`、draw 数、历史字节、回读范围和分配量。`queue.submit` 返回仅代表命令已提交，无法观测实际呈现时注明代理指标。计时中不插入逐帧 GPU 等待。

| 用例 | 固定场景（6000×6000） | 必查结果 |
| --- | --- | --- |
| T1 | 1000×1000 矩形，旋转、缩放、跨多块远移，应用、撤销、重做 | 首帧、硬边、源区清除及历史覆盖 |
| T2 | 1500×1500 羽化套索，高曲率 Warp、贝塞尔手柄、5 个 SoftField 点 | 帧间隔、松手恢复、半透明边缘、蒙版与轮廓 |
| T3 | 大笔触结束且脏块待同步时立即进入，应用后立刻再编辑 | 最新像素、待同步集合、后台追平 |
| T4 | 无选区，分别用稀疏层、空层和全幅层 | 内容边界、枢轴、空层拒绝、预算降级 |
| T5 | Move → Transform，分别应用、取消、切层、卸载和撤销重做 | 首帧所有权、原始选区、单条历史 |

**候选性能目标**为 T1/T2 热态进入 P95 < 25 ms、应用 P95 < 35 ms，60 Hz 环境拖拽帧间隔 P95 ≤ 16.7 ms。Phase 0 记录基线并按设备确认预算，T3/T4 按分支分别报告。没有实测前不承诺提速倍数或内存峰值。

### Phase 1 · 保持蒙版紧凑，减少重复工作（P0）

1. 共享一次 profile 判定。保留 `isMaskThresholdFilledRect` 的 Alpha > 128 与 `normalizeMaskToBinary` 的 Alpha > 127 两套现有阈值。支持空、全实心及局部 compact。二值化后重算非零紧边界并裁剪，保留全空时原有边界回退行为。`sourceBounds` 优先按实际变换蒙版覆盖求取，仅复用已验证同版本、同覆盖的边界。
2. 覆盖 `splitImageBySelectionMask`、`createLocalFloatingSelectionOwner`、`computeAlphaBounds`、`cloneSelectionSnapshot` 和诊断路径。用 `sampleCompactSelectionAlpha` 或等价局部索引，区分原始快照与变换用蒙版。无变化应用和历史恢复保留紧凑数据。此阶段仍允许旧路径分配整层像素图。
3. 预览、重绘、提交统一传快照。`syncSelectionMaskSnapshotToGpu` 仅在引用等于 Store 蒙版时自动取元数据，二值化结果须携带自己的 bounds 与匹配的 R8，或由内嵌 compact 推导。仅对不可变快照或有版本的输入去重，核对实际绑定的 generation、设备、尺寸、原点与模式。其他工具改绑、内容变化、清空、释放或设备重建后重新校验。可变 ImageData 不按引用全局早退。
4. 两个预览入口共享底图同步记录，按会话、图层、底图版本及 Tile 跟踪，新增覆盖只传新块。其他写入、驱逐、重建、回退、结束后失效。把 CPU/GPU 显示切换或 CPU 新绘制作为清屏依据。同步其他可见层也要检查待回写标记，避免上传过期 CPU 数据。旧路径的 `syncLayerTilesFromCanvas` 会登记临时底图并解除 Tile 固定，取消、无变化应用或回退时要恢复真实图层来源及已覆盖的块。
5. `cpuCommitWarpMesh` 改为首次 CPU 图像或蒙版回退才构造并共享。`pushUndo=false` 复用撤销栈，写入时复制。松手先取消过期 RAF、恢复细分上限并处理软变形清理，再提交一次最终预览，保留交接首帧专用调度。

**验收要求**

紧凑输入进入、拖拽、取消及无变化应用时不新增 RGBA 蒙版物化。固定覆盖且绑定有效的连续帧，蒙版与底图重复上传均为 0。新增、失效或换绑的块必须正确更新。覆盖 Alpha 127/128/129、空选、全选、路径边界与像素边界不一致、拖拽中重绘和松手立即应用。

### Phase 2 · 单层 GPU 只读预览（P0）

**2A 先做普通选区。** 新逻辑拆到 `freeTransform/gpuTransformSessionSource.ts` 等独立模块，旧路径作为可切换的对照。

1. 在 `openFreeTransformSession` 跳过同步之前，统一解析候选目标与回退到活动层的规则，检查可见、未锁定、栅格层、渲染器存在、选区已就绪、管线与回退能力。Move 交接单独处理。异步准备结束后重验文档、图层、选区版本和会话，过期结果释放。保持同步 `openSession` 的调用约定，异步准备放在外层或同步迁移所有调用者。
2. 待回写 Tile 以 GPU 为准，不得用旧 Canvas 覆盖。CPU 更新的内容先按现有同步规则上传，确认驱逐块可恢复。无法证明数据完整时保留原同步入口。`captureLayerTransformSource` 的 bounds 是 `{left, top, right, bottom}`，从 `{x, y, width, height}` 转换，保存文档原点。检查纹理尺寸和驻留预算。返回 `false` 也可能已缓存纹理，清理后区分透明内容与采集失败，保留空像素选区可变换的语义。
3. 修改 `src/gpu/types.ts`、`transformGpuBridge.ts`、`resolveGpuTransformLayerPayload` 与 `resolveTransformSourceView`。目前 `sourceCanvas` 必填且先检查 Canvas 再查缓存。区分自有 GPU 源、Canvas 源和 Move 借用源，GPU 源按设备、源 ID、尺寸和版本校验，未命中显式失败。预览允许无 `baseLayerCanvas` 的只读底图。按决策 A 在预览与提交中共用覆盖计算。
4. `restoreSource`、`clearSession`、异常与卸载按源类型清理。只读预览取消或无变化应用时撤销排队帧、清展示所有权、恢复 Store 蒙版并重绘，不写回 CPU 原图，不新增历史。旧 CPU 预览仍需恢复原图。任何 GPU → CPU 切换先取得同版本原像素，不能让同步预览回调直接消费缺失的 `beforeImage`。无法恢复时明确失败，禁止用空图或旧图重试。
5. **阶段间兼容**。Phase 3 完成前，应用时在第一次修改原层之前按需同步并构造 CPU Before，复用完整旧提交、历史和共享浮层流程。禁止先提交再补 Before。回到兼容提交时先以原图重建旧路径所需的源和底图，避免对局部源重复遮罩。若预览中会切到未支持的 Warp 路径，须先接通安全切换，否则该会话从进入起使用兼容路径。

**2B 整层单独启用。** `listTiles` 只能给出保守范围，已分配块可能透明、部分填充或被驱逐。只有版本匹配且覆盖全部内容的非零 Alpha 精确边界可直接用于控件和枢轴。缺失时先沿用同步扫描，标记为兼容分支。后续若采用 GPU 归约，CPU 获取结果仍需等待回读，单独评估。整层提交必须先记录原像素，再清除源区并合成目标。

**验收要求**

T1/T2/T3 命中只读路径时，进入与拖拽不主动回读图层，不调用全图 `getLayerImageData`、`splitImageBySelectionMask` 或创建全图底板。T4 分开统计命中和回退。验证移远、缩小、同块部分重叠、完全出界、取消、无变化应用和切换 Warp。T5 保持原交接行为。

### Phase 3 · 可撤销提交与后台同步（P0）

按 3A → 3B → 3C 顺序启用。3A 可独立用于兼容路径，3B 先保留前台回写，3C 全部通过后才能去掉它。

#### 3A. 在修改图层前准备精确选区

- 按决策 B，以实际提交几何求保守目标外包矩形，包含边界取整和裁剪。不要用包含原位置的 `dirtyRect` 直接分配。合法几何完全出界时生成空选区，仍须提交原区清除。无效几何、资源失败和空结果分别处理。
- 可选 GPU 版本把现有同步 `transformGpuSelectionMask` 接口及调用链改为可等待的结果。`copyTextureToBuffer` 行距按 256 字节对齐，检查纹理和缓冲区上限，分块时保留采样邻域。`mapAsync` 后逐行去填充，在解除映射前复制有效数据。等待时间计入应用延迟。失败时在写图层前切回局部 CPU。
- 对非零 Alpha 求紧边界并还原文档坐标，生成 `compactSelectionMask`、`createLazySelectionImageData` 和匹配的 `gpuMaskR8`。快照保留 `selectionPath: []`、`marchingAntsOutline: null`、`selectionMaskPending: false`。空选区清空蒙版与边界。此时只准备结果，发布时才 `applySnapshot`，避免提交挖空读到新蒙版。Worker 传副本，历史与 Store 不丢失缓冲区。

#### 3B. 先确定历史模式，再写像素

1. 复用 `finalizePromiseRef` 合并重复应用。冻结原始选区、有效变换蒙版、源和几何，取消旧 RAF。无交接且无变化提前返回。交接沿用原 `historyEntryId`、`historySnapshotMode`、`selectionBefore` 和必要的 `cpuBeforeImage`，不得二次开启、二次挖空或释放借用源。
2. 用决策 A 的去重写入集合预估预算。参考 `useCanvasGpuSyncRuntime.beginGpuStrokeHistory` 的功能开关、淘汰和 `removeEntriesById`，避免与画笔的 pending ID 冲突。关闭、缺失、预算不足或 `beginStroke` 返回 `'cpu'` 时，**写入前**取得有效 CPU Before，保留现有 CPU 前后快照及同步回写。局部 CPU 历史需另行支持带坐标恢复，当前不能把局部图当整图传入。
3. `GpuCanvasRenderer.commitTransform` 已有 `historyCapture`。扩展到仅源区和新分配块，第一次写前捕获 Before，最后一次写后捕获 After，原本不存在的块保留空状态。校验捕获结果与实际覆盖，交接补齐原位置的 After。统一由事务调用方完成一次 `finalizeStroke`，不要在渲染器与外层重复完成。
4. 将布尔提交结果扩展为含模式、历史 ID、实际 Tile、写入状态和失败阶段的结果。保留 `gpu-transform-commit-noop-fallback` 的保护。取消全图 diff 前，为预期变化的提交增加等效验证，例如 GPU 比较受影响区域的 Before/After 并只回读变化标志。仅凭非空 Tile 列表不能发现错误空写。验证等待计入应用耗时，未通过时保留兼容路径。
5. `history.ts` 用可区分的 CPU / GPU 条目，兼容旧条目、含 CPU 副本的交接和 CPU 模式的必需原图。仅在快照完整且可恢复时允许 GPU 条目只存层 ID 与选区快照。`useLayerHistoryNavigation` 的单层 GPU 分支失败后目前会读 `beforeImage` 或跳过无 `afterImage` 的图层。要同时修改 undo 和 redo，缺少有效副本时恢复栈位置、保持选区不变并报告失败。覆盖返回 false、异常、设备重建、历史淘汰和 redo 清空。
6. 层像素、选区与历史应作为一次操作完成。写前失败释放本次预留。写后、发布前失败须用可用的 Before 恢复图层、选区、浮层和待同步状态，再丢弃临时历史。交接失败恢复到待处理的 Move 状态，不能直接回滚成 Move 之前。无法恢复时中止并报告，禁止重复贴入。成功发布 `pushTransform`、选区并标脏后才释放会话。提交点后的缩略图或清理失败不再重放事务。

#### 3C. 使图层回写退出前台

- 通过 Canvas 装配层接入 `trackCanvasDirtyTiles`、`trackPendingGpuCpuSyncTiles` 和 `schedulePendingGpuCpuSync`。在重绘和后续操作可见前登记全部实际改动并固定 Tile，清除旧预览所有权，防止把已提交内容再合成一遍。历史恢复也要追踪对应 Tile。
- `gpuBackgroundSyncScheduler.ts` 当前按坐标删除待写标记。同块旧回读在新编辑后完成时，须以版本校验或串行屏障保护 **写 CPU、删除标记、解除固定** 三步，不能只在 `onTileWritten` 之后判断。覆盖旧提交 → 撤销 → 重做和连续两次编辑同块。失败保留最新待写数据，强制同步后复核是否完成。
- 提交后仍须提供与结果层等价的共享浮层。可先仅同步新选区所需 Tile 再提取，单列这部分等待。只有 Move、再次变换和 CPU 消费者均支持同版本 GPU 源或惰性提取，才可移除预提取。缩略图读取最新 GPU 内容或在相应版本同步后生成。魔棒、图层 Alpha、保存和导出等 CPU 消费者必须按需等待，失败不可读取过期数据。
- 只在这些条件成立的 GPU 历史路径撤掉原先覆盖全部受影响 Tile 的前台 `readbackTilesToLayer`。原来的“回读失败不得完成历史”测试保留给依赖回读的分支。异步分支新增后台失败后仍能撤销、重试同步且不重复入栈的测试。

**验收要求**

T1–T5 应用后立即撤销、重做和再次编辑，后台同步前后均比对图层及选区。单独注入预算不足、蒙版回读失败、空写、快照缺失、旧回写晚到和提交后清理异常。报告 CPU 兼容、局部回读和纯 GPU 图层提交各自的时间与字节数。

### Phase 4 · Warp 网格和交互更新（P1）

按 Phase 0 结果分别评估以下改动，每项独立开关和对照，保留提交细分与现有手柄上限。

1. **曲面求值**。在 `warpSurface.ts` 和 `warpMesh.ts` 预计算上、下两条随 u 变化和左、右两条随 v 变化的贝塞尔边界。方形网格的边界求值从 `4(N+1)²` 降至 `4(N+1)`，内部插值和残差仍按顶点计算。保留最小半径、smooth 与 Gaussian、包络和强度。中间值保持原精度，最后写入复用的 Float32 顶点区。CPU 仍可生成完整三角形，旧 GPU cell 分支可先跳过无用的三角形对象。
2. **网格试验**。新建 `gpuWarpMeshRenderer.ts` 和 `tileWarpMesh.wgsl`，顶点为 `(destX, destY, srcX, srcY)`，每顶点 16 字节。按设备与细分缓存索引，三角形顺序保持 `tl-tr-bl`、`tr-br-bl`。选择能容纳最大索引的类型。使用完整 Tile 视口和局部 scissor，整数文档中心对应 `(dest - tileOrigin + 0.5) / viewportSize`，再映射至 NDC 并翻转 Y。边缘 Tile 以实际设置的视口为准。保持源纹理原点、预乘双线性和裁剪规则。
3. **两次绘制**。采样写入独立清空的临时附件，按原顺序预乘 source-over，随后在完整有效区域合成底图。仅源区无需发网格。对比旧单 cell 直绘和多 cell 两段式的量化差异。单独处理镜像、折叠、退化三角形和共享边。若蒙版复用网格，仍须按决策 B 合并并匹配精确结果，不能复用图像混合。Mesh 分支绕开旧 cell 生成、分桶与 uniform 容量估算。统计实际顶点处理量，防止每块重画全网格抵消收益。
4. **交互与轮廓**。按事件及时更新 `sessionRef` 的最新几何，按 RAF 合并预览、控件和工具栏显示。松手、提交、局部撤销、切换模式与取消必须使用正确快照并取消过期任务。保留拖拽中冻结起始选区轮廓、松手更新、下次拖拽沿用上次结果的行为。复用不可变路径，显示 LOD 仅影响轮廓。用 React Profiler 统计由几何更新触发的提交。
5. **按测量追加**。若绑定创建仍明显耗时，再缓存 BindGroup，键包含设备、布局、uniform 缓冲和各纹理视图，随扩容、换源、换蒙版释放。预览按屏幕曲率降细分需单独做视觉对照，不影响提交和历史。

**验收要求**

T2 分别报告 JS 构建、命令编码、实际绘制次数、帧间隔与 React 提交。测试整数与亚像素位移、跨 Tile、半透明边缘、棋盘格、镜像、折叠和退化网格。非折叠网格逐通道差异超过 1 LSB 即拒绝启用，差异在阈值内也要检查边界覆盖、裂缝与可见色偏。精确选区、无变化应用和撤销重做要求逐字节一致。

### Phase 5 · 多图层与 CPU 回退（P2）

- 多层保持共享变换边界和各层独立源。需联动修改 Hook、两个预览入口、图层栈合成和提交。当前 GPU 历史按单层记录，先设计可整体预留、回滚、淘汰和恢复的一组快照，并同步更新 `useCanvasGpuHistoryBridge` 的存活 ID 收集。任一层准备失败时整组走兼容路径，不能逐层产生独立历史。
- CPU 回退逐步改用局部浮层与复用缓冲，显式传递文档坐标偏移。优化 `warpRasterizer.ts` 前先对照内部、边缘和抗锯齿像素。验证多层不同内容范围、部分锁定、空层、预算失败和中途失败恢复。

## 5. 验证与发布条件

- 仅在明确的兼容、提交验证、选区结果或 CPU 按需消费边界回读。GPU 快速路径进入和拖拽不新增主动回读。资源替换与释放遵循 `deferGpuResourceDestroy` 和队列提交时序，旧 RAF 不得复用已释放资源。
- 浮动会话沿用 `floatingEditPresentationOwner` 与现有公开入口。每次交接只产生一次文档历史。新增逻辑拆分为小模块，保留文件体积与浮动会话边界检查。
- 实施时每阶段跑对应专项单测及 `pnpm verify:standard`。合并前跑 `pnpm verify:strict`，并确认 Windows、macOS Rust lint 均通过。strict 已覆盖 standard 时无需重复。性能对照与 E2E 单独运行。
- 交接回归使用 `pnpm test:e2e:functional e2e/free-transform-floating-session.spec.ts`。默认 `playwright.config.ts` 仅匹配 `app.spec.ts`。为 T1–T4 新增基准时显式配置测试匹配并确认实际运行，不能把用例未匹配当成通过。

| 范围 | 重点补测或复核 |
| --- | --- |
| 蒙版与边界 | `compactSelectionMask.test.ts`、`SelectionMaskGpu.test.ts`、`selectionMaskOperations.test.ts`，检查懒加载、版本失效、全选和 Worker 副本。 |
| 会话与交接 | `useFreeTransformTool.test.ts`、`useFreeTransformSessionController.test.tsx`、`useCanvasGpuTransformPipeline.test.tsx`，检查共享浮层、空写回退、重复提交及交接失败。 |
| 资源与像素 | `GpuCanvasRenderer.transform.test.ts`、`tileTransformCompositeShader.test.ts`、`transformGpuBridge.test.ts`，保留源码断言意图，增加真实 WebGPU 输出与旧路径的像素对照。 |
| 历史与同步 | `GpuStrokeHistoryStore.test.ts`、`useLayerHistoryNavigation.test.ts`、`gpuBackgroundSyncScheduler.test.ts`，验证栈位置、数据版本、失败恢复与脏块释放。 |
