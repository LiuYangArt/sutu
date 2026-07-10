# Issue #237 套索选区内容移动性能优化实施计划

> 日期: 2026-07-10
> 状态: Phase 1 功能已落地但性能阶段门未通过；Phase 2A/2B 待实施
> Issue: https://github.com/LiuYangArt/sutu/issues/237
> 分析基线: `master` / `aa6bed3fdfa018d30546eae9b7a8eb613031dec7`；状态复核基线: `master` / `7914b6c7`（2026-07-10）
> 用途: 本文是自包含实施与 handoff 文档。下一位 agent 应先关闭 Phase 1 观测缺口，再依次完成 Phase 2A 启动路径局部化与 Phase 2B GPU tile history/Undo；禁止继续用首帧调度补丁替代根因优化。

## 1. 问题与结论

Issue #237 的目标是在 4000x4000 文档上显著改善套索选区内容移动的拖拽响应，同时保持提交像素、选区几何和 Undo/Redo 完全正确。

当前 Move Tool 虽然只重绘脏区，但拖动热路径仍是 CPU 预览再上传 GPU，不是真正 GPU-first:

```text
pointermove
  -> useMoveTool.applyMovePreview
  -> Canvas2D 清理/回填 base + 绘制 floating
  -> compositeAndRender(movePreview)
  -> runGpuMovePreviewFrame
  -> 脏 tile: getImageData + queue.writeTexture
  -> GpuCanvasRenderer.renderLayerStackFrame
  -> Selection store 更新完整 path
  -> SelectionOverlay 重建/重绘 path
```

判断: **可优化，且收益预期高。** 首阶段应复用现有 Free Transform GPU projective translation 预览链路，让每帧只更新 transform 参数并提交 GPU pass；CPU 像素、完整 selection path/mask 和历史只在会话边界处理。
### 1.1 2026-07-10 实施后复核

用户实测确认：连续拖动已经顺畅，但 `pointerdown -> first visible movement` 仍有明显延迟，移动后的 `Ctrl+Z` 也有轻微卡顿。因此 **Phase 1 不能标记为性能验收完成**。

当前完成度：

- 已完成：GPU translation preview runtime、每帧零 CPU preview upload/readback、transient selection offset、单次 commit/history、cancel/zero-move hardening、GPU/像素/E2E 正确性测试。
- 未完成：真实 4000x4000 baseline/optimized artifacts；pointerdown、commit、Undo 分阶段耗时；峰值内存与复制字节；性能门槛对比。
- 已确认残余根因：起拖同步创建/读取/复制全尺寸 Canvas/ImageData；`FloatingSelectionSession` 对 `selectionMask/baseImage/floatingImage` 多次深拷贝；GPU sync 后重复构建 selection/base；Move 强制整层 CPU history，Undo 整层读取、替换、上传；同步缩略图 PNG 编码。
- “GPU preview 首帧绘制后再 capture history”的调度尝试已随 `9b9f5a63` 合入（`waitForMovePreviewPaint` + `historyPromise` 后置）。用户实测确认它未消除起拖卡顿——它只改变调度顺序，pointerdown 同步大对象工作仍在（见 §2.3）。保留其正确性价值，但不得视为性能修复。
- 诊断埋点已随 `5312d8c6` 落地（`src/components/Canvas/moveSelectionPerfDiag.ts` + `moveSelectionPerfTracking.ts`），pointerdown / session-prep / GPU-prepare 阶段事件已接线；**Undo 事件（`undo-*` 枚举已定义）尚未在 `useLayerHistoryNavigation.ts` 接线**，`artifacts/issue-237/` baseline 尚未生成。这两项即 Phase 1 Closure（§7.1）的剩余工作。

结论：后续不再继续调整 `requestAnimationFrame`/timeout 顺序。必须按本文 Phase 2A/2B 缩小数据规模和 Undo 工作量。

### 1.2 残余卡顿的精确定位（供 Phase 2 实施者直接使用）

起拖卡顿（pointerdown → 首个可见移动），按预估成本降序：

1. `useMoveTool.ts:741` `await captureBeforeImage(false)` → `useLayerOperations.ts:143` → `layerRenderer.ts:548` 整层 `getImageData(0,0,w,h)`（4000x4000 ≈ 64MB CPU 读取，强制 CPU history）。→ Phase 2B Task B1 移除。
2. `moveTool/sessionGpuSyncRefresh.ts:27-93` GPU sync 后**第二次**全画布 selection/base 重建（`buildSelectionPreviewData` + `buildSelectionAnchorBaseCanvas` 各跑两遍）。→ Phase 2A Task A2 消除。
3. `useMoveTool.ts:673` `composeFloatingCanvas` 构建全文档尺寸 sparse source canvas（`width*height*4` 字节）供 GPU 上传。→ Phase 2A Task A3（`sourceTextureOrigin`）消除。
4. `moveTool/sessionPreparation.ts:73-92` + `persistSharedSelectionSession.ts:40-47` + `floatingSelectionSession.ts` 共 3 份全尺寸 ImageData 深拷贝（base/floating/mask）。→ Phase 2A Task A1 消除。
5. `useMoveTool.ts:553,774` 全文档尺寸 preview canvas 分配 + 全画布 `drawImage`。→ Phase 2A Task A4 消除。

Undo 卡顿（`useLayerHistoryNavigation.ts:75-112` 的 `stroke` 分支，Move entry 因 `snapshotMode:'cpu'` 永远走 CPU 分支）：

1. `getLayerImageData` + `setLayerImageData` 两次整层 CPU 读写（各 ≈ 64MB）。
2. `syncGpuLayerForHistory` 整层 GPU→CPU 同步。
3. `updateThumbnail` 同步 `toDataURL('image/png')` PNG 编码阻塞稳定帧。

→ 全部由 Phase 2B（GPU tile history + 异步缩略图）消除。

## 2. 已确认热点

### 2.1 拖动每帧的 CPU/GPU 往返

- `src/components/Canvas/useMoveTool.ts:529-610`: 每个 rAF 在全尺寸 `previewCanvas` 上重绘脏区。
- `src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts:487-519`: Move 预览进入 `runGpuMovePreviewFrame`。
- `src/components/Canvas/movePreviewGpuSync.ts:106-139`: 每帧将预览脏 tiles 从 Canvas2D 同步到 GPU。
- `src/gpu/layers/GpuLayerStore.ts:176-202`: 每 tile 执行 `getImageData`、行对齐复制和 `queue.writeTexture`。
- `src/gpu/layers/GpuCanvasRenderer.ts:766-1058`: GPU layer-stack render 仍以 `visibleTiles` 为循环基数；4000x4000、512 tile 时约 64 tiles/帧。

拖动成本随移动选区覆盖 tile 数、图层数和选区路径复杂度上升。即使脏区裁剪生效，CPU raster + CPU->GPU upload 仍在高频链路。

### 2.2 每帧选区状态 churn

- `src/components/Canvas/useMoveTool.ts:486-501`: 每帧复制所有 contours/points，并写 Zustand 的 `selectionPath`/`bounds`。
- `src/components/Canvas/SelectionOverlay.tsx:142-161,228-350`: store 更新会触发路径 memo 更新；marching ants 画布继续遍历完整 path 绘制。
- `src/stores/selection.ts:707-762`: `beginMove` 深拷贝 path，`commitMove` 最终重新栅格化 mask。mask 当前不是每帧重建，这是正确行为，必须保留。

### 2.3 会话边界的大对象分配与同步

- `src/components/Canvas/useMoveTool.ts:200-282`: 起拖创建局部 mask/floating，但同时创建全尺寸 base canvas。
- `src/components/Canvas/useMoveTool.ts:733-739`: 起拖创建全尺寸 preview canvas，并启动 GPU->CPU 同步 + CPU history capture。
- `src/components/Canvas/useMoveTool.ts:403-436,831-838`: 持久化 floating session 时把 base/floating 转成全尺寸 `ImageData`。
- `src/stores/floatingSelectionSession.ts:39-49,70-101`: store 写入和读取都会深拷贝三份 `ImageData`。
- 4000x4000 RGBA 单份约 64 MB；多份 Canvas/ImageData 同时存在会形成明显内存峰值和 GC 压力。

### 2.4 异常被静默吞掉

- `src/components/Canvas/useMoveTool.ts:701`: finalize 异常被 `.catch(() => undefined)` 吞掉。
- `src/components/Canvas/useMoveTool.ts:736-739`: GPU 同步/history capture 异常同样被吞掉。

实施时必须补上下文并 rethrow 或进入明确的产品级失败状态；不得继续静默提交一个没有可靠 before snapshot 的移动。

## 3. 目标、非目标与验收门槛

### 3.1 目标

1. WebGPU 主路径拖动期间不执行 `getImageData`、GPU readback、CPU 图层合成或 CPU->GPU tile 重复上传。
2. 拖动每帧只更新 transient `dx/dy` 和 GPU translation uniforms/command submission。
3. 完整 selection path/mask 只在 pointerup 成功提交时更新一次。
4. CPU fallback 行为明确、正确，且不依赖 silent fallback。
5. 有效拖动只产生一条 history；零位移不产生 history。

### 3.2 非目标

首阶段不做以下重构:

- 不重写整个 selection store/history 系统。
- 不把 `FloatingSelectionSession` 立刻改成完整 GPU-native 生命周期。
- 不优化整层 Move 模式；Issue 首个交付只针对 `mode === 'selection'`。
- 不改变选区边缘栅格化、抗锯齿、blend mode、tiling preview 或输入路由语义。

### 3.3 性能验收

固定场景: 4000x4000、非空 active layer、复杂不规则套索、选区至少覆盖 1000x1000，连续拖动 5 秒。

- 记录 `pointerdown -> first preview frame`。
- 记录拖动帧 P50/P95/P99。
- 记录 `pointerup -> stable committed frame`。
- GPU 主路径拖动阶段 `getImageData/readback = 0`。
- GPU 主路径拖动阶段 base/source upload 只允许 session prepare 各一次；每帧 upload = 0。
- 拖动帧 P95 `< 16.7ms`，且相对同机基线至少降低 50%。
- 记录 touched/rendered tile 数、上传/回读字节、峰值 Canvas/ImageData 估算。

### 3.4 正确性验收

- preview 与 commit 像素差每通道 `<= 1`。
- selection path、bounds、mask 与最终位移一致。
- Undo/Redo 同时恢复像素、path、bounds、mask。
- history 增量: 有效拖动 `+1`，零位移 `+0`。
- 快速拖动、越界拖动、工具切换取消、pointercancel、active layer 变化均不留 preview 污染。

## 4. 必须保持的不变量

1. **GPU authoritative 内容先同步**: 在 CPU 拆出 base/floating 之前，active layer 的 pending GPU tiles 必须已同步到 CPU，除非实现了等价的 GPU-only source extraction。本计划 Phase 1 仍保留会话开始时的这次同步。
2. **before snapshot 先于像素修改**: history capture 成功前禁止修改 authoritative layer pixels；失败必须中止提交。
3. **同一 history item**: 像素 before/after 与 `selectionBefore/selectionAfter` 必须属于同一条记录。
4. **一次拖动一次历史**: 有效拖动恰好一条，零位移不产生历史，也必须 discard 已准备的 pending capture。
5. **取消无副作用**: cancel/tool switch/pointercancel 不修改 layer pixels、selection mask/path 或 history。
6. **padding 不退化**: 保留 `SELECTION_MASK_EDGE_PAD_LEFT/TOP/RIGHT/BOTTOM` 和 `MOVE_PREVIEW_DIRTY_PAD=4` 的视觉覆盖语义。参考 `docs/postmortem/2026-02-10-move-selection-preview-clip-corruption.md`。
7. **fallback 明确**: WebGPU 不可用时走 Canvas2D fallback；GPU session prepare/render 发生运行时异常时，不得在同一拖动中静默切到可能语义不一致的路径。应取消本次会话、记录原因并恢复原画面。

## 5. 目标架构

### 5.1 GPU 主路径

```text
pointerdown
  1. await GPU authoritative tile sync
  2. capture before history; 保存 selectionBefore
  3. 按选区 bounds+padding 一次性构建 local mask/floating
  4. 一次性构建 base layer canvas
  5. prepareMoveSelectionGpuPreview(session):
       - 上传 base dirty tiles 一次
       - 上传 floating source texture 一次并按 sourceId 缓存
       - 建立 active preview payload

pointermove/rAF
  1. 更新 session.dx/dy ref
  2. 计算 source/destination union dirtyRect
  3. 构建 translation quad/inverse matrix
  4. renderPreparedMoveSelectionGpuPreview(payload)
  5. SelectionOverlay 只读取 transient offset，不写完整 path

pointerup
  1. 确认 history capture 成功
  2. commit GPU transform 或保守地走现有 CPU final commit
  3. path/bounds 平移一次，mask 重建一次
  4. saveStrokeToHistory({ selectionBefore, selectionAfter }) 一次
  5. 清理 source texture、preview payload、transient offset
```

推荐 Phase 1 提交仍复用现有 CPU final commit，以缩小风险: GPU 只负责高频 preview；pointerup 使用 `renderSelectionPreview(..., clipRect:null)` 更新 CPU layer，再正常 mark dirty/render。由于昂贵工作只发生一次，它不影响拖动帧目标。GPU commit/readback 可作为后续独立优化，不要和首阶段绑死。

### 5.2 CPU fallback

保留现有 Canvas2D preview 语义，但结构上与 GPU 主路径分流:

- `previewBackend: 'gpu-translation' | 'cpu-canvas'` 在 pointerdown 后确定，会话中不变。
- CPU fallback 继续使用局部 dirty rect 重绘和 `movePreview`；禁止删除现有回归保护。
- 只有 WebGPU 不可用/feature gate 关闭时选择 fallback。GPU 后端运行时失败应显式取消，而不是 silent catch 后继续。

### 5.3 选区 overlay transient offset

不要每帧修改 `selectionPath`。建议新增独立、窄范围的 transient store，避免整个 selection store 的大对象更新:

```ts
interface SelectionMovePreviewState {
  active: boolean;
  offsetX: number;
  offsetY: number;
  sessionId: string | null;
}
```

可放在新文件 `src/stores/selectionMovePreview.ts`。`SelectionOverlay` 订阅 offset，在绘制 existing path 前执行 `ctx.translate(offsetX, offsetY)`；原 `selectionPath` 引用保持不变。pointerup 时调用一个纯函数生成最终 path/bounds，并一次性写回 selection store，然后调用现有 `commitMove` 或新增等价的 `commitMoveByOffset`。

不要把 transient offset 写进持久化设置、document state 或 history。

## 6. Phase 1 文件级实施任务

### Task 0: 基线诊断闭环

新增 `src/components/Canvas/moveSelectionPerfDiag.ts`，模式参考 `transformGpuDiag.ts`，开发环境按开关启用。至少记录:

- `session-start`, `history-ready`, `gpu-prepare-start/success/fail`
- `preview-frame` 的 CPU duration、backend、dirty tile count
- `base-upload`, `source-upload`, `readback` 次数/字节
- `commit-start/success/fail`, `session-cancel`, `session-cleanup`

提供机器可读 snapshot/export，测试和人工验收可直接取得汇总；默认关闭，不要在正常运行中刷 console。artifact 建议写到 `artifacts/issue-237/`，至少包含 `baseline.json`、`optimized.json`、`preview.png`、`committed.png`、`diff.json`。

### Task 1: 抽出 GPU translation payload 构建

在 `src/components/Canvas/transformGpuBridge.ts` 增加或复用纯函数，输入 source bounds、`dx/dy`、canvas size，输出单 cell `GpuTransformRenderParams`:

- destination quad = source bounds 平移后四角。
- inverse matrix = destination -> source 的平移逆矩阵。
- `sourceId` 在整个 move session 内稳定。
- `useSelectionMask=false`，因为 source canvas 已经是 masked floating pixels。
- `clampSourceSamplingToBounds=false`，`sourceEdgePaddingPx=0`，保持 soft irregular selection 边缘；最终值需用像素一致性测试确认。
- `dirtyRect` 必须覆盖 source hole、上一帧 destination 和当前 destination 的 union，并保留既有 padding。

注意: 现有 transform shader 使用**全局文档坐标采样**。当前 local floating canvas 不能直接作为 source，除非同时扩展 `GpuTransformRenderParams`/shader 支持 source texture origin。首阶段二选一:

1. **低风险方案**: 复用 `composeFloatingImage` 生成一次全尺寸 sparse source canvas，再上传一次并缓存。拖动热路径达标，但起拖内存仍较高。
2. **推荐后续优化方案**: 新增 `sourceTextureOrigin`，shader 在采样时减去 origin，从而直接上传 bounds-sized floating canvas。该变更需单独测试，不要无测试混入。

Phase 1 优先选择 1，先消除每帧成本；Phase 2 再完成 bounds-sized source。

### Task 2: 建立 Move GPU preview runtime

建议新增 `src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.ts`，不要继续膨胀 `useCanvasGpuSyncRuntime.ts`。公开最小接口:

```ts
prepareMoveSelectionGpuPreview(params): { sessionId: string; sourceId: string } | null
renderMoveSelectionGpuPreview(params): boolean
clearMoveSelectionGpuPreview(sourceIds?, reason?): void
```

接入点为 `src/components/Canvas/index.tsx -> useCanvasMoveRuntime -> useMoveTool`。

实现要求:

- prepare 时将 active layer 的 base dirty tiles 同步到 `GpuLayerStore` 一次。
- source texture 依赖 `GpuCanvasRenderer.transformSourceTextures` 的 `sourceId` cache，一次上传后每帧复用。
- render 时调用 `renderLayerStackFrameWithTransformPreview`，不得调用 `runGpuMovePreviewFrame`。
- 非 active layers 仍用 revision gate 的 `syncLayerFromCanvas`，不得每帧强制上传。
- clear 时必须 `releaseTransformSources([sourceId])` 并清 active payload。
- 避免与 Free Transform 共用单一 owner ref 后互相覆盖。若复用 `activeGpuTransformPreviewRef`，必须增加 owner/sessionId；更推荐独立 `activeGpuMovePreviewRef`，由 composite/render 调度明确保证同一时刻只激活一个 preview owner。

### Task 3: 改造 `useMoveTool` 会话状态机

修改 `src/components/Canvas/useMoveTool.ts`，并在超过 1000 行前拆分 helper。建议把 preview backend/helper 放入新目录 `src/components/Canvas/moveTool/`。

关键改动:

1. `MoveSession` 增加 `previewBackend`、`sessionId/sourceId`、history readiness/error、transient offset 生命周期字段。
2. pointerdown 的异步准备不能再 detached + swallow。Move preview 只有在 authoritative sync、history capture、source/base prepare 成功后才能进入可提交状态。
3. GPU selection preview 每帧不调用 `renderSelectionPreview`、`compositeAndRender({movePreview})` 或 `applySelectionPreviewPath`。
4. CPU fallback 保留上述旧路径。
5. pointerup 若准备仍在进行，应 await 同一个 promise；失败则 cancel + restore，禁止提交。
6. 零位移路径必须清理 GPU preview/source、取消 selection move、discard pending history capture。当前 API 没传 `discardCapturedStrokeHistory`，需要补到 `useCanvasMoveRuntime/useMoveTool`。
7. finalize/cancel/unmount/tool switch 全部走同一个幂等 cleanup，避免 texture/ref/session 泄漏。
8. 将 `catch(() => undefined)` 改为带 `sessionId/layerId/phase` 上下文的错误路径。产品事件 handler 顶层可记录并取消会话，但不得伪装成功。

### Task 4: 选区几何只在提交时更新

- 新增 `src/stores/selectionMovePreview.ts` 或等价 transient 模块。
- `SelectionOverlay.tsx` 对 existing paths 应用 offset，不复制 points。
- `useMoveTool` pointermove 只写两个 number；pointerup 才将 `originalPath` 平移并更新 `bounds`。
- `src/stores/selection.ts` 推荐新增 `commitMoveByOffset(dx, dy, docWidth, docHeight)`，内部一次性生成 path + mask，避免依赖拖动期间已经变更的 `selectionPath`。
- cancel 只清 transient state，selection durable state 保持原引用/值。

### Task 5: 保持 history 和 floating session 兼容

Phase 1 暂不改变 `FloatingSelectionSession` schema，但要保证:

- GPU preview 与现有 move/transform 跨工具 floating session 行为一致。
- `persistSharedSelectionSession` 只在 pointerdown/commit 边界调用，不得进入 pointermove。
- before capture 成功后才允许 commit；selection before/after 与像素同条 stroke history。
- GPU preview 清理不得释放 Free Transform 仍持有的 sourceId。

若发现 Phase 1 因 floating session 复制导致 pointerdown 无法接受，停止扩大代码范围，记录基线并进入 Phase 2，而不是在同一改动中重写 history。

## 7. 剩余工作: Phase 1 Closure + Phase 2A/2B

### 7.1 Phase 1 Closure: 先补观测，不再改调度

目标：把“起拖卡、Undo 卡”拆成可测阶段，建立同机可复现基线。此阶段只允许 diagnostics、测试工具和 artifact 生成，不做新的性能重构。

必须将 `session-start` 计时点移动到 `handleMovePointerDown` 第一条有效语句之前，并记录：

- `pointerdown-enter`、`selection-extract-start/end`、`base-build-start/end`。
- `floating-session-bind/upsert/clone` 的次数、耗时和复制字节。
- `gpu-sync-start/end`、`gpu-preview-first-submit`、`first-preview-painted`。
- `history-capture-start/end`、`commit-start/end`。
- `undo-start/end`，并细分 `gpu-apply`、CPU `getLayerImageData/setLayerImageData`、GPU re-upload、selection apply、thumbnail encode、final render。
- `performance.measureUserAgentSpecificMemory()` 可用时记录会话前后内存；不可用时至少按 Canvas/ImageData 尺寸累计估算字节。

固定 4000x4000 场景生成：

```text
artifacts/issue-237/baseline-current.json
artifacts/issue-237/baseline-current-summary.md
artifacts/issue-237/preview.png
artifacts/issue-237/committed.png
artifacts/issue-237/diff.json
```

阶段门：能够从 JSON 明确回答 pointerdown、history、Undo 各阶段谁占主导。没有 artifact 不得宣布 Phase 1 完成。

### 7.2 Phase 2A: 启动路径局部化

目标：消除起拖时与文档面积成正比的同步 CPU 分配、读取和复制。GPU 主路径的准备成本应主要与 selection bounds/touched tiles 成正比。

#### Task A1: 定义局部 floating session contract

将 `FloatingSelectionSession` 改为 owner-owned、bounds-sized 数据；建议 contract：

```ts
interface FloatingSelectionSession {
  sessionId: string;
  layerId: string;
  ownerTool: 'move' | 'transform';
  status: 'active' | 'finalizing' | 'closed';
  sourceBounds: TransformBounds;
  mask: ImageData;                 // local bounds only
  floatingCanvas: HTMLCanvasElement; // local bounds only, immutable owner
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
  revision: number;
}
```

- 删除全尺寸 `baseImage/floatingImage/selectionMask` 所有权；base 由 GPU authoritative layer + source-hole dirty tiles 表达。
- store 内只持有唯一 owner object；`bind/peek/finalize` 返回只读引用或 lightweight handle，不克隆像素。
- 只有 history/export/platform boundary 允许显式 clone，并由调用方命名 `cloneForHistoryBoundary`。
- 禁止 `masksHaveSameAlpha` 扫描整张 mask。复用判断改为 `sessionId + layerId + selection revision/buildId`；selection store 需暴露稳定 revision。
- Move 和 Free Transform 必须同时迁移，禁止保留新旧双 schema fallback。

#### Task A2: 单次局部 selection extraction

- pointerdown 仅构建一次 bounds+padding 的 local mask/floating，GPU sync 后不得无条件重复构建。
- 若 GPU authoritative tiles 尚未在 CPU，GPU 主路径直接从 GPU tile/source texture 建立 floating source；不得先同步整层到 CPU。
- CPU fallback 才允许同步必要 dirty tiles，并仅构建局部 floating；不创建全尺寸 preview canvas。
- 增加最小 drag threshold：按下后只记录候选会话，首次超过阈值才准备 selection/history；零位移点击不分配 snapshot。

#### Task A3: `sourceTextureOrigin`

扩展 `GpuTransformRenderParams`、transform uniform/shader 和 source texture cache：

- source texture 上传 `floatingCanvas.width x height`，并携带 `sourceTextureOrigin={x: bounds.left,y: bounds.top}`。
- shader 文档坐标采样时减去 origin；dirty rect、edge padding 和 inverse matrix 仍使用文档坐标。
- source upload bytes 必须从 `documentWidth*documentHeight*4` 降为 `localWidth*localHeight*4`。
- preview/commit 与 CPU reference 每通道 diff `<=1`，覆盖越界、软边缘、multiply、上下可见图层。

#### Task A4: 去除全尺寸 base/preview

- `useMoveTool` GPU selection path 不调用 `buildSelectionAnchorBaseCanvas`、`composeFloatingCanvas(width,height)` 或 `persistSharedSelectionSession` 的全尺寸 readback。
- GPU preview/commit 以 active layer tiles 为 base；source hole 由 transform commit/preview 的 dirty tile pass 清除。
- `useMoveTool.ts` 已接近 1000 行，实施时先拆到 `moveTool/sessionPreparation.ts`、`moveTool/sessionLifecycle.ts`，不得让主文件超过 1000 行。

Phase 2A 阶段门：4000x4000 固定场景中 `pointerdown -> first preview painted` P95 `< 50ms`，且相对 `baseline-current.json` 至少降低 50%；起拖全尺寸 ImageData clone/readback 次数为 0；拖动热路径既有门槛继续通过。

### 7.3 Phase 2B: GPU tile commit/history/Undo

目标：Move commit 与 Undo/Redo 只处理 source/destination union touched tiles，消除整层 CPU snapshot、整层替换和整层 GPU re-upload。

#### Task B1: 复用统一 GPU history entry

- Move 使用既有 `GpuStrokeHistoryStore.beginStroke/captureBeforeTile/captureAfterTile/finalizeStroke/apply`，不要建立第二套 Move-only history store。
- `captureBeforeImage(false)` 从 GPU Move 主路径移除；CPU fallback 仍使用 CPU history。
- entry 继续使用现有 `stroke` contract：`snapshotMode:'gpu'` + `entryId/layerId/selectionBefore/selectionAfter`，避免扩展局部兼容类型。
- 在开始 commit 前创建 GPU entry；`GpuCanvasRenderer.commitTransform({historyCapture})` 对 touched tiles 捕获 before/after；失败必须丢弃 active entry 并恢复，不得 push history。

#### Task B2: GPU authoritative commit

- pointerup 复用已准备的 local source 和最终 transform 调用 `commitTransform`，不得再用 CPU `renderSelectionPreview(...clipRect:null)` 写整层。
- commit 返回 `committedTiles` 后只标记这些 tiles dirty；CPU mirror 使用 `trackPendingGpuCpuSyncTiles + schedulePendingGpuCpuSync`，不要阻塞稳定显示。
- selection `commitMoveByOffset` 仍只执行一次；selection snapshot 与 GPU entry 属于同一 history item。
- export/save 通过现有显式 sync/readback 获得一致 CPU 内容。

#### Task B3: Undo/Redo 关键路径

- GPU history 命中时直接 apply tile textures、恢复 selection snapshot、渲染稳定帧；不得调用整层 `getLayerImageData/setLayerImageData`。
- 只同步/失效 touched tiles；CPU fallback 必须有明确原因与 metrics，禁止 silent fallback。
- `updateThumbnail` 从 Undo/Redo 同步关键路径移出，改为 coalesced idle task；缩略图生成避免同步 `canvas.toDataURL('image/png')` 阻塞首个稳定帧。测试需提供可等待的 flush hook。
- Undo/Redo diagnostics 输出 apply tile 数、GPU submit、CPU sync bytes、thumbnail duration 和 `shortcut -> stable frame`。

Phase 2B 阶段门：Move history 为 `snapshotMode:'gpu'`；Undo/Redo CPU full-layer readback/upload 为 0；4000x4000 场景 `Ctrl+Z -> stable frame` P95 `< 50ms` 且相对 baseline 至少降低 50%；Undo/Redo 像素与 path/bounds/mask 完全恢复。

### 7.4 明确禁止项

- 不再用额外 rAF、timeout、microtask 或“先显示后计算”掩盖同步大对象工作。
- 不并行保留两套 floating session schema，不增加 silent fallback。
- 不为 Move 新建独立 history entry 类型，除非既有 GPU stroke contract 被证明确实无法表达，并先更新本文设计。
- 不提前优化共享 layer-stack visible tile 遍历；只有 Phase 2A metrics 证明其成为首要瓶颈后再单独立项。

## 8. 测试矩阵

### 8.1 单元测试

- `src/components/Canvas/__tests__/transformGpuBridge.test.ts`: translation quad、inverse、dirty rect、越界 clamp。
- 新增 move GPU pipeline tests: prepare 只上传一次；连续 100 帧不上传/不 readback；cleanup 释放准确 sourceId。
- `src/components/Canvas/__tests__/useMoveTool.test.ts`:
  - GPU selection pointermove 不调用 Canvas2D preview upload 路径。
  - 复杂 path 在拖动中引用不变，transient offset 更新。
  - commit 一次性更新 path/mask/history。
  - 零位移 discard capture 且 history 不增长。
  - history prepare reject 时不提交像素，并暴露错误上下文。
  - tool switch/pointercancel cleanup 幂等。
- `src/components/Canvas/__tests__/SelectionOverlay.test.tsx`: offset 通过 canvas transform 应用，不重建 path。
- `src/stores/__tests__/selection.commit.test.ts`: `commitMoveByOffset` 的 path/bounds/mask。
- 保留并运行 `movePreviewGpuSync.test.ts`，因为 CPU fallback 仍依赖它。

### 8.2 GPU/像素一致性

扩展 `src/gpu/layers/GpuCanvasRenderer.transform.test.ts` 或新增专用测试:

- hard/soft irregular edge、半透明像素、selection near canvas edge。
- translation preview 与现有 CPU `renderSelectionPreview` 结果比对，通道误差 `<=1`。
- active layer opacity/blend modes: normal、multiply，且上下各有可见层。
- source hole、旧 destination、新 destination 都正确刷新，无白块/透明矩形污染。

### 8.3 E2E

扩展 `e2e/move-tool.spec.ts`:

- 真正创建 lasso selection 后拖动，不只覆盖 full-layer move。
- preview 截图与 pointerup committed 截图像素 diff。
- Undo/Redo 后像素和 marching ants 同步恢复。
- 连续快拖、越界、工具切换取消。
- 4000x4000 性能用例可单独标记，避免普通 CI 因机器差异 flaky；输出机器可读 metrics，而不是只断言固定毫秒。

### 8.4 Phase 2 新增测试

- `src/stores/__tests__/floatingSelectionSession.test.ts`: bind/peek/finalize 不复制像素；revision 不一致拒绝复用；Move/Transform 共享 owner 生命周期。
- `src/components/Canvas/__tests__/useMoveTool.test.ts`: drag threshold 前零分配；selection extraction 只执行一次；GPU 主路径不调用整层 base/floating/history API。
- `src/components/Canvas/__tests__/transformGpuBridge.test.ts` 与 shader tests: `sourceTextureOrigin` 坐标、边缘、dirty rect。
- `src/gpu/layers/GpuCanvasRenderer.transform.test.ts`: local source preview/commit、history before/after 仅 touched tiles。
- `src/gpu/layers/GpuStrokeHistoryStore.test.ts`: Move entry finalize/apply/prune/budget fallback。
- `src/components/Canvas/layerOperations/useLayerHistoryNavigation` tests: GPU Undo/Redo 不走整层 CPU fallback；selection 同条 entry 恢复；thumbnail 在稳定帧之后执行且可 flush。
- E2E 输出 `pointerdown -> first painted`、`pointerup -> stable`、`undo/redo -> stable`，同时验证 preview/commit/Undo/Redo 像素。

### 8.5 最小验证命令

```bash
pnpm -s vitest src/components/Canvas/__tests__/useMoveTool.test.ts src/components/Canvas/__tests__/SelectionOverlay.test.tsx src/components/Canvas/__tests__/movePreviewGpuSync.test.ts src/components/Canvas/__tests__/transformGpuBridge.test.ts src/stores/__tests__/selection.commit.test.ts src/stores/__tests__/floatingSelectionSession.test.ts --run
pnpm -s vitest src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/gpu/layers/GpuStrokeHistoryStore.test.ts --run
pnpm -s playwright test e2e/move-tool.spec.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

每个 Phase 完成后执行 standard verification；最终合并前执行 `pnpm check:all`。Playwright 生成的 `playwright-report/` 改动不得混入提交。

## 9. 后续执行顺序与阶段门

1. **保护现场**：读取 `git status/diff` 确认工作区干净（截至 `7914b6c7` 已干净，首帧调度尝试与 perf 埋点均已合入）。
2. **Phase 1 Closure**：只补 diagnostics 和 4000x4000 artifacts，得到 pointerdown/Undo 分阶段 baseline。
3. **Phase 2A contract tests**：先写 local session、no-clone、revision、single-extraction、source origin 测试。
4. **Phase 2A implementation**：同步迁移 Move + Free Transform floating session，接入 local source origin，删除 GPU 路径全尺寸 base/preview。
5. **Phase 2A gate**：正确性全绿并生成 `optimized-phase2a.json`；未达到首帧门槛时只按 metrics 定位。
6. **Phase 2B history tests**：先覆盖 Move GPU entry、commit failure、Undo/Redo、CPU fallback 与 thumbnail scheduling。
7. **Phase 2B implementation**：GPU `commitTransform({historyCapture})`、touched tile sync、GPU Undo/Redo、异步缩略图。
8. **Phase 2B gate**：生成 `optimized-phase2b.json`；满足 Undo 门槛、像素和 selection 恢复。
9. **Final review**：`pnpm check:all`、standard verification、E2E、diff review、文件大小检查、artifacts 汇总。

每个阶段必须独立可验证。CPU Canvas2D fallback 保留，但只在 WebGPU 不可用或 GPU history budget 明确不足时使用，并记录原因。

## 10. 风险与决策点

1. **现有 transform source 使用全局坐标**: 这是 local floating texture 复用的主要阻塞。Phase 1 用全尺寸 sparse source 最稳，Phase 2 再加 origin。
2. **现有 transform render 仍遍历 visibleTiles**: 首阶段消除了 CPU raster/upload，但 64 tile layer-stack render 仍可能占用预算。只有 metrics 证明它成为主瓶颈后，才给 `renderLayerStackFrame` 增加 render tile subset；不要预先改共享渲染器。
3. **history capture 当前强制 CPU before image**: `captureBeforeImage(false)` 会同步 active layer 并读取整层，已被用户实测证明仍会影响起拖与 Undo。Phase 2B 必须改为既有 GPU tile history；仅 CPU fallback 保留整层 CPU snapshot。
4. **preview owner 冲突**: Move 和 Free Transform 都可能使用 transform source cache；必须按 owner/sessionId 精确清理，禁止全量 `releaseTransformSources()`。
5. **异步 pointerdown**: 用户可能在准备完成前 pointerup/tool switch。状态机必须支持 `preparing -> active -> committing/cancelled -> closed`，所有 await 后重新检查 session token。
6. **选区抗锯齿**: 不得以缩小 bounds/padding 或改成硬 mask 换性能。像素 diff 是合并门槛。

## 11. 回滚策略

- GPU selection move preview 由独立 feature gate 控制，默认在验证通过后开启。
- 运行时 gate 关闭时直接使用现有 CPU Canvas2D fallback。
- 回滚只需关闭 gate/移除 GPU wiring，不应回退 selection/history 正确性测试和 diagnostics。
- GPU session 失败时本次操作取消并恢复 base；不得自动提交 fallback 结果。

## 12. 建议 Skills

- `implement`: 按本文阶段实现代码。
- `tdd`: 先落 translation、state machine、history 不变量测试。
- `code-change-verification`: 所有 `src/**` 改动完成后强制执行。
- `playwright`: 运行/扩展 `e2e/move-tool.spec.ts` 并生成截图 artifacts。
- `systematic-debugging`: 若 GPU preview 与 commit 像素不一致，按 shader/source coordinate/dirty tile 顺序定位。
- `code-review`: 合并前重点审查 history、cancel cleanup、source texture 生命周期和 silent catch。

## 13. 交付格式

下一位 agent 的最终交付至少包含:

- `status`: completed / partial / blocked。
- `summary`: Phase 1 Closure、Phase 2A、Phase 2B 各自完成范围。
- `verification`: 每条命令及结果。
- `performance`: baseline-current/phase2a/phase2b 的 P50/P95/P99、首帧/提交/Undo/Redo 时延、clone/upload/readback 次数与字节、artifact 路径。
- `correctness`: pixel diff、history 增量、Undo/Redo、cancel 场景结果。
- `next_action`: 仅列真实遗留或 Phase 2 是否需要启动。
- `retry_command`: 失败检查的精确复现命令。