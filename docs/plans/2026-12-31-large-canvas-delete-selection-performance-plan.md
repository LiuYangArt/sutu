# Sutu 大画布下选区 Delete 清除内容性能优化方案

> 日期 2026-12-31 · 已按当前工作区源码修订，尚未实施或实机测量。
>
> 范围为 4000×4000、6000×6000 及以上画布，在活动选区内按 `Delete` 清除当前图层像素。保留快捷键、透明擦除、选区、历史顺序及后续工具读取结果。
>
> 相关方案见 [大画布选区与低端 GPU](2026-12-30-large-canvas-selection-and-low-end-gpu-performance-plan.md) 和 [Free Transform / Warp](2026-12-31-large-canvas-free-transform-warp-performance-plan.md)。

## 1. 结论与优先级

先把清除成本限制在选区范围，再让符合条件的清除直接在 GPU 上完成。**第一阶段沿用 Canvas 2D 的 `destination-out`，第二阶段只启用通过像素对照的 GPU 路径。** 两条路径共用选区校验、操作顺序、历史命名、文档脏标记与验收用例。

| 阶段 | 交付 | 通过条件 |
| --- | --- | --- |
| Phase 0 | 固定基准、原版像素和历史样本 | 分清蒙版、同步、快照、上传、绘制和缩略图开销 |
| Phase 1 · P0 | 操作排序、局部 CPU 擦除、区域历史、局部回传 | 局部样本消除全图蒙版和全图快照，连续清除及撤销结果与原版一致 |
| Phase 2 · P0 | GPU 分块擦除、独立 GPU 历史、后台回写 | 热路径无前台读回，失败不重复擦除，立即读取和历史回放正确 |

全选、超大包围盒、冷启动和显存不足单独验收。保留局部 CPU 路径作为回退。选区填充 `Alt+Backspace` 会给空块写入新内容，另行评估，不改动本次以外的填充行为。

## 2. 现状与规模

常规入口为 [registry.ts](../../src/commands/registry.ts) 的 `layer.deleteOrClearSelection`。快捷键系统尚未初始化时，[App.tsx](../../src/App.tsx) 还有备用入口。两者经 `window.__canvasClearSelection` 调用 [useLayerOperations.ts](../../src/components/Canvas/useLayerOperations.ts) 的 `handleClearSelection`。

| 目前的操作 | 代价和触发条件 |
| --- | --- |
| 先等 `syncGpuLayerForHistory`，再检查锁定状态、结束浮动会话 | 有待回写图块时可能阻塞。Move 浮动期间 [后台同步器](../../src/components/Canvas/canvasRuntime/gpuBackgroundSyncScheduler.ts) 会跳过该层，随后落地的像素和选区可能已变化 |
| 无区域参数的 `getLayerImageData`，随后 `pushCpuStrokeHistory` | 整层读取一次。[history.ts](../../src/stores/history.ts) 默认再克隆一次，入栈保留一份。首次撤销还会捕获重做用的 `afterImage` |
| `toNativeImageData`、整幅临时画布和全图 `drawImage` | [紧凑蒙版](../../src/stores/compactSelectionMask.ts) 首次访问惰性 `.data` 时展开整幅 RGBA，随后可能复用。临时画布仍会重复创建 |
| `markLayerDirty` → 合成 | 可见层走 GPU 同步且 revision 变化、未被 pending 跳过时，[渲染器](../../src/gpu/layers/GpuCanvasRenderer.ts) 会请求整层上传。[GpuLayerStore](../../src/gpu/layers/GpuLayerStore.ts) 通常逐块读 CPU Canvas、检查透明度，仅上传有内容的块 |
| `updateThumbnail` | 交互路径同步生成缩略图，需单独计时 |

6000×6000 的 RGBA8 数据每份 144 MB，按 512×512 划分为 12×12 共 144 块。1000×1000 的紧凑蒙版约 1 MB，区域 RGBA8 快照 4 MB，依对齐命中 4、6 或 9 块。以上是数据规模，分配峰值、内存流量和耗时分别实测。

## 3. 两条路径的共同约束

### 3.1 按键目标和执行顺序

1. **在分派前识别构建中的选区。** 两个入口都先检查 `selectionMaskPending`，再决定是否走正常删层分支。[selection.ts](../../src/stores/selection.ts) 的新建操作可能暂时没有蒙版，加减选、羽化可能保留旧蒙版，从图层 Alpha 创建选区时甚至可能仍为 `hasSelection=false`。这些按键只能等待原操作成功或取消，禁止转成删除图层。确实无选区且无构建任务时，保留原有单层、多层及背景层规则。
2. **绑定原请求。** 按键时记录文档会话、目标层 ID 与实例、画布尺寸、选区构建 ID 或已就绪蒙版版本。等待中的请求只接受同一构建成功的结果。构建失败、取消、被替代或结果为空时终止，不能拿旧蒙版继续。[waitForSelectionMaskBuild](../../src/components/Canvas/useSelectionHandler.ts) 只表示等待结束。需补充按构建 ID 区分成功、失败和取消的完成信号，并覆盖选区历史入栈及自动填充收尾。
3. **先结束浮动操作。** 校验目标存在且未锁定，执行 `onBeforeCanvasMutation('clear-selection')`。Move 落地会更新选区并写自己的历史，重新取得落地后的层、蒙版、bounds 和版本，再做同步决策。落地失败立即终止。未锁定隐藏层仍可清除，背景层同样擦为透明，不能调用会补背景色的 `clearLayer`。
4. **按操作顺序执行。** 让 Delete、Undo、Redo、历史跳转共享文档级顺序，先完成已开始的笔画或选区提交。入口保持现有快捷键调用方式，内部暴露可等待的完成信号。排队的连续 Delete 每次读取上一步结果，各自入栈。导出、保存和取色等后发读取等待前序清除提交。等待选区完成时，选区自身的收尾不能排在该 Delete 后面。新笔画或其他写入不能插入快照与提交之间。
5. 每次异步等待后复核目标、锁定、蒙版及内容版本。区分前序已排序的写入和外部替换，不能因上一次 Delete 改变内容版本丢掉后续按键。换文档、删层、换选区或尺寸变化导致目标失效时取消旧请求。释放订阅与队列占用，失败带上下文上报，后续请求仍可执行。

### 3.2 像素和历史语义

- 以原版 Canvas 2D `destination-out` 的实际结果为基准。理论上输出 Alpha 为 `A × (1 − M / 255)`，其中 M 为 8 位选区覆盖率。M 为 0 时保留原像素，为 255 时清零。羽化选区每次按键均以上次存储后的结果继续衰减。
- Canvas 合成中的预乘和 8 位取整会影响低 Alpha 的颜色。仅在直通 RGBA 上改 Alpha 无法保证逐字节等价。用同一初始图层对照每次操作、回写及导出结果，未通过的蒙版类型继续用局部 Canvas 2D。
- 成功的清除使用 `createHistoryEntryId('clear-selection')`，保留 [清除选区 / Clear Selection](../../src/components/HistoryPanel/historyTimeline.ts) 和 `setDocumentDirty(true)`。不取消选区，不合并连续按键。实际写入用 `trackCanvasDirtyTiles(layerId, tiles, GPU_TILE_SIZE)`，由 [canvasDirtyTiles.ts](../../src/stores/canvasDirtyTiles.ts) 将 512 像素图块换算为 256 像素的保存单元。
- **空层也要保留原有撤销顺序。** 现有有效选区清除即使像素未变也会入栈、清空重做并标脏。跳过这一步会让紧接着的撤销误退到上一笔。对能证明无变化的情况，可增加显式的无像素变化历史标记，Undo/Redo 只移动该条记录，不分配图层画布。须同步修改历史类型、入栈校验与双向回放，不把缺失快照当作空操作。标记未实现前沿用正常区域历史。无效请求、锁层或取消不入栈。

## 4. Phase 1 · 局部 CPU 擦除与历史回放

新增 `src/components/Canvas/layerOperations/clearSelectionCpu.ts`。在 `useLayerOperations.ts` 保留入口，把区域计算、像素操作和回传拆开测试。

### 4.1 得到精确区域和最新底图

- 优先从 `getCompactSelectionMaskFromImageData` 获取蒙版。以蒙版的非零覆盖范围为准，包含羽化外缘，左上向下取整，右下向上取整，裁到画布内。使用半开区间 `[left, right) × [top, bottom)`，历史保存 `{x, y, width, height}`。不可用蚂蚁线、路径或移动预览外框替代蒙版。
- `isFullCanvasSolid` 表示全选，即使 `alpha.length === 0`。普通 compact 按原始 `bounds` 的偏移和行宽取值，不访问惰性 `.data`。普通 RGBA 蒙版按文档行宽读 Alpha，没有可靠边界时可扫描原生 Alpha 求界。校验文档尺寸和数据长度，非法输入不能放大为全选。
- 在读取 `layer.ctx` 或 `layer.canvas` 前检查 [isUnallocatedTransparentLayer](../../src/components/Canvas/canvasRuntime/syncLayerToGpu.ts)。仅当没有待填充颜色、待回写或其他未落地内容，且能确认图层为空时，走第 3.2 节的空层处理。
- **CPU 读取前必须追平 GPU。** 首版复用 `syncGpuLayerForHistory`，在浮动会话结束后等待目标层已有回写，确认该层不再 pending。若仍有未同步图块就终止，不能用旧底图。该等待计入回退成本。后续若只同步交集，须覆盖即将上传的完整图块并保留其他 pending 和 pin，另测并发回写。

### 4.2 擦除和入栈

1. 用 [getLayerImageData(layerId, snapshotRegion)](../../src/utils/layerRenderer.ts) 取得独占的 `beforeImage`。全选实底蒙版可直接 `clearRect`，仍需可撤销快照。6000×6000 满层全选回退时单份快照仍为 144 MB。
2. 普通选区只构造局部 Alpha 对应的 RGBA 蒙版，写入可复用的小画布。保存并恢复图层上下文，在文档坐标按 1:1 用 `destination-out` 绘制。大区域按块填充和绘制蒙版，确保缓冲区复用时覆盖旧值，每块仅写一次，限制临时缓冲区峰值。避免先读取再回写整个目标区域的直通 RGBA。禁止为 compact 创建整幅原生蒙版。
3. 先备好资源和快照再写入。分块写入中途失败时，用原快照恢复已写区域并同步受影响的显示缓存，报错并结束。成功后调用 `pushStroke({ layerId, entryId, snapshotMode: 'cpu', beforeImage, snapshotRegion, transferBeforeImage: true })`。当前 `pushCpuStrokeHistory` 未透传后两项，需扩展或直接调用 store。移交后不再修改快照。

### 4.3 回传与撤销重做

- GPU 显示开启、目标为当前可见层、整层基线已同步且没有冲突预览时，调用 `syncLayerTilesFromCanvas` 仅上传命中块。该方法会解除这些块的 pin、局部失效并递增内容代次，**不会更新整层 `layerRevisions`**。增加只读基线检查，不能把部分上传登记为整层同步。
- 局部回传成功时无需再调用 `markLayerDirty`。基线不明、隐藏层或 CPU 显示时走原有 `markLayerDirty`，确保恢复显示后重新同步，必要时允许整层上传。保留原有预览失效行为，不能让旧渐变或变换预览盖住结果。
- [useLayerHistoryNavigation.ts](../../src/components/Canvas/layerOperations/useLayerHistoryNavigation.ts) 已支持按区域获取 `afterImage` 和按偏移恢复，但 CPU Undo/Redo 都会调用 `markLayerDirty`，且 CPU Redo 写入前未像 Undo 一样等待同步。让本次区域历史的两向回放共用上述同步、回传和脏块逻辑。同步失败、缺快照或应用失败时恢复已弹出的历史位置，禁止跳过该条。
- 先呈帧，后调度缩略图。[historyThumbnailScheduler.ts](../../src/components/Canvas/layerOperations/historyThumbnailScheduler.ts) 目前只接收 `undo | redo`，需扩展清除任务或抽出通用调度。按文档和图层合并任务，执行前检查实例和内容版本。

## 5. Phase 2 · GPU 优先的局部擦除

新增 `canvasRuntime/useCanvasGpuSelectionClear.ts` 和 `src/gpu/layers/gpuCanvasRendererSelectionClear.ts`。预检、预算和写入共用同一份图块列表。优先保持提交段同步，避免在预检和写入之间让出执行权。

### 5.1 写入前的判定

| 检查 | 处理 |
| --- | --- |
| 显示、历史和目标层 | 要求 GPU 显示可用、渲染器和历史仓库有效、无冲突写入，且目标层可见、底图版本可信。当前 [gpuLayerStackPolicy.ts](../../src/components/Canvas/gpuLayerStackPolicy.ts) 还按工具限制 `gpuHistoryEnabled`，不能只看 WebGPU 是否可用。首版不改变工具策略 |
| 蒙版身份与精度 | 在渲染器内部读取 [SelectionMaskGpu](../../src/gpu/layers/SelectionMaskGpu.ts) 的绑定。普通蒙版要求 `BOUNDED`、有效纹理、原点和逻辑范围匹配，且 `texWidth === width && texHeight === height`。降采样或范围不符走 Phase 1 |
| 全选和缺失蒙版 | `NONE` 同时用于无蒙版和紧凑全选，shader 对它返回 1。只有同一请求已明确验证 `isFullCanvasSolid` 才允许按全选解释。`EMPTY` 或意外的 `NONE` 必须核对源蒙版，不能默认白色覆盖 |
| 蒙版复用 | [syncStoreSelectionMaskToGpu](../../src/components/Canvas/canvasRuntime/useCanvasGpuSelectionSync.ts) 会调用 `setSelectionMask`，复用纹理对象仍可能重新写纹理。复用须验证渲染器、蒙版身份与版本、bounds、R8 数据及 `getSelectionGeneration()`，预览替换绑定后重绑。单独统计上传次数和字节 |
| GPU 图块 | 将候选分成驻留、已驱逐的干净块、已知透明、状态未知。仅在整层基线可信时跳过已知透明块。已驱逐块用 [ensureTileResident](../../src/gpu/layers/gpuCanvasRendererResidency.ts) 从可信 CPU 来源恢复，恢复期间保护已取得的图块。无法证明透明或无法恢复时回退。驻留块也可能全透明，不能承诺零工作量 |
| 待回写图块 | 已在 GPU 上且 pending 的块以 GPU 最新内容为准，禁止被旧 CPU 画布覆盖。pending 块异常缺失时先解决同步错误，不得当作透明，也不得在同步失败后转 CPU 擦除 |

### 5.2 独立历史与预算

- 用本次专属的 `entryId` 和 [GpuStrokeHistoryStore](../../src/gpu/layers/GpuStrokeHistoryStore.ts) 的 `beginStroke`。可参考 [gpuTransformTransaction.ts](../../src/components/Canvas/canvasRuntime/gpuTransformTransaction.ts) 的独立事务。避免复用 [beginGpuStrokeHistory](../../src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts) 管理的笔画 `pendingGpuHistoryEntryIdRef`，也不占用 `beforeImageRef`。
- 根据实际拟写入的唯一图块数计算 `expectedBytes = count × getBytesPerTileSnapshot() × 2`。已证实为空的列表先处理空层语义，不申请历史。RGBA8 下 4–9 块需 8–18 MiB，144 块需 288 MiB，可能超过 256 MiB 的最低预算。估算不含临时纹理、图层驻留和蒙版。
- 单次需求超过总预算直接走 CPU。预算紧张时首版优先保留已有可撤销记录，剩余额度不足或 `beginStroke` 返回 `'cpu'` 即回退，不为尚未成功的 Delete 提前淘汰旧历史。记录回退原因与频率，连按和满栈场景单独评估。预检失败释放本次持有的临时资源，保留之前已存在的 pin。

### 5.3 编码、提交和失败处理

1. 在 [tileSelectionFillComposite.wgsl](../../src/gpu/shaders/tileSelectionFillComposite.wgsl) 增加 `fs_clear`，复用 `sample_selection_mask`、布局和动态偏移，在 [gpuCanvasRendererPipelines.ts](../../src/gpu/layers/gpuCanvasRendererPipelines.ts) 创建独立 pipeline。保持 `fs_main` 原行为。先验证硬边，再验证带部分覆盖的抗锯齿和羽化蒙版。仅凭羽化半径为 0 不能断定蒙版只有 0 和 255。
2. 蒙版为 0 时原样返回，完全擦除时输出透明黑。部分覆盖先按目标格式量化 Alpha，量化为 0 时也清零 RGB。例如底图 Alpha 字节为 1、蒙版为 240，浮点结果约 0.000231，大于原草案的 0.0001 阈值，存回 RGBA8 时却为零。低 Alpha 颜色与连删误差按第 6 节判定。
3. 参考 [commitSelectionFillEffect](../../src/gpu/layers/gpuCanvasRendererColorEffects.ts) 的局部绘制。预分配足够的 uniform 槽位，每块用独立偏移。同一 encoder 内逐块捕获 Before、渲染到独立临时纹理、拷回、捕获 After。部分图块先复制原图块再用 `loadOp: 'load'` 保留外围。可串行复用一个临时图块，最终一次提交。不得读写同一 attachment，不为已知透明块创建图层纹理。
4. **提交前**检查每次 `captureBeforeTile` 和 `captureAfterTile` 的布尔返回值、图块集合与目标版本。预期的能力或预算不足可回退。编码异常时放弃未提交的 encoder，清理本次 active 历史、临时纹理和新增 pin，带上下文抛出。
5. **提交后**立刻登记本次写入的块，调用 `trackPendingGpuCpuSyncTiles` 合并旧 pending、更新版本和 pin，避免旧回写覆盖。紧邻执行 `finalizeStroke(entryId)` 和 `pushStroke({ layerId, entryId, snapshotMode: 'gpu' })`，中间不插入其他历史操作，避免 [历史桥接](../../src/components/Canvas/canvasSession/useCanvasGpuHistoryBridge.ts) 清理尚未入栈的快照。再标脏、安排后台同步并呈帧。
6. **提交后禁止再走 CPU 重擦。** 历史尚未发布且仍持有目标时，用 `applyActiveStroke` 或 `apply` 获取 Before，配合 `applyHistoryTiles` 恢复并重新登记回写，确认恢复完整后才释放快照。已入栈后若仅呈帧或缩略图失败，保留已提交的历史并报告错误。设备丢失或无法确认恢复时显式报错，不能用过期 CPU 数据宣称成功。

### 5.4 缓存、回写和读取

- 在 `GpuCanvasRenderer` 增加薄入口，仅对提交坐标执行 `invalidateComposedTilesForCoords` 并调用内部 `bumpLayerContentGeneration`。避免复用 `createColorEffectContext` 中会调用 `markAllDirty` 的回调。GPU 写入不递增 CPU revision。[layerStackCache.ts](../../src/gpu/layers/layerStackCache.ts) 只忽略当前活动层的内容代次，图层栈、活动层或 revision 改变时仍可能全局失效。
- `bumpLayerContentGeneration` 和 `trackCanvasDirtyTiles` 已更新内容版本，不重复手动递增。复用 `schedulePendingGpuCpuSync` 的 400 ms 防抖与分片回写。Undo/Redo 也必须更新 pending 版本并保持脏块完整，确保回写中途的新操作优先。
- 内容版本稳定后通过 `updateWhenLayerReady` 安排空闲缩略图任务。该函数在无 pending 时会立即调用回调，回调应只负责入队。保存、导出、吸管、魔棒和图层 Alpha 提取分别核对真实读取入口，能读最新 GPU 就直接读，依赖 CPU 的入口先完成必要同步。切换到 CPU 显示时也要追平。

## 6. Phase 0 基准与逐阶段验收

在改动前采集原版，再对 Phase 1 和 Phase 2 重放同一组输入。固定 6000×6000、3–5 个可见图层，记录设备、运行时、显存预算、工具、缩放、视口、图层内容与选区坐标。每组预热 5 次、独立采样至少 30 次，重置像素、选区、历史占用及 pending 状态。冷启动、驱逐恢复、连续操作和预算不足分别统计，补测 4000×4000 和超过纹理上限的蒙版。

| 用例 | 操作与必须检查的结果 |
| --- | --- |
| D1 局部矩形 | 1000×1000，分别从 (512, 512)、(500, 512)、(500, 500) 开始，命中 4、6、9 块。立即撤销、重做，检查偏移、块外像素和历史名称 |
| D2 羽化连删 | 1500×1500 套索、24 px 羽化，间隔 120 ms 连按 3 次，再连续撤销和重做。另测零间隔请求、蒙版孔洞、跨块边缘、右下残块。逐步核对像素与历史条数 |
| D3 刚落笔 | 保留与选区重叠及不重叠的待回写块，立即清除 800×800。分别在回写前、分片途中和完成后撤销、重做、导出、保存重开和取色。旧笔画不得复现或丢失 |
| D4 全选与预算 | `Ctrl+A` 清除稀疏层、满层、待填充背景层。强制预算充足、剩余不足、单次超限及 GPU 历史禁用。检查无全选蒙版展开、无旧历史误删 |
| D5 空区与驻留 | 未分配透明层、已分配透明块、选区只覆盖块内透明像素、已驱逐但含内容的块、未同步隐藏层。验证空层撤销顺序、隐藏层再次显示、背景透明和锁层拒绝 |
| D6 异步顺序 | 新建、加减、羽化及图层 Alpha 构建期间按 Delete，模拟取消、失败、自动填充、换层、换文档、锁层与浮动 Move 落地。检查不删层、不用旧蒙版、不乱序 |
| D7 事务故障 | 注入历史捕获失败、提交前异常、提交后发布失败、同步失败。检查图块、历史栈、文档脏状态、pending、pin 和资源释放，下一次请求可继续执行 |

### 6.1 正确性门槛

- 用真实 Canvas 2D 和 WebGPU 回放相同底图，逐像素比较原版、局部 CPU、GPU 提交、后台同步、Undo/Redo 与导出。包含半透明底色及 Alpha 和蒙版字节 `0, 1, 2, 127, 128, 254, 255` 的组合。检查选区外不变、完全透明无残色、每次连删后的 RGBA 和黑白底合成。发现差异时记录坐标与最大通道差，保留对应 CPU 路径。源码字符串断言和 mock 只用于检查接线。
- 补充命令分派、选区完成信号、局部历史、图块驻留、回写竞态和失败恢复测试。复用 `historyTimeline.test.ts`、`useLayerHistoryNavigation.test.ts`、`GpuLayerStore.residency.test.ts`、`GpuStrokeHistoryStore.test.ts`、`gpuBackgroundSyncScheduler.test.ts` 等覆盖相邻行为。

### 6.2 性能指标与放行

| 指标 | 验收口径 |
| --- | --- |
| 局部 CPU | D1 未展开的 compact 保持 `hasMaterializedSelectionImageData === false`，单份 Before 为 4 MB，首次 Undo 另计 After。GPU 显示且可见活动层基线已同步、无冲突预览时，Delete 和两向回放各自最多上传命中块，不触发整层扫描 |
| GPU 热路径 | D1–D3 仅统计已就绪、图块及蒙版驻留、基线有效且预算足够的样本。清除至首个包含结果的显示帧提交前，由清除触发的 `readbackTilesToLayer`、`getLayerImageData`、`toNativeImageData`、整层上传均为 0。检查蒙版重复上传和实际重合成块数 |
| 时间 | 分别报告按键到显示帧提交、按键到可观测呈现、后台追平的 P50/P95。D1 热路径按键到显示帧提交 P95 暂定目标 ≤ 15 ms，待基准校准。无法观测呈现时注明缺测，不能用提交时间代替 |
| 资源与回退 | 统计主线程最长任务、临时内存峰值、历史用量、上传及读回字节、GPU 命中率和回退原因。D4–D7 分开报告，不能只展示热路径。验证用的显式像素读回放在计时区间外 |

实施时新增逻辑放在独立模块，主文件保留薄入口，遵守 `pnpm check:file-size`。前端改动后跑专项测试和 `pnpm verify:standard`。合并前跑 `pnpm verify:strict`，确认 Windows、macOS Rust lint 均通过。若某一 GPU 分支未通过正确性门槛，保留 Phase 1 对应路径，不发布该分支。
