# Issue #237 后续修复 2：选区移动改为 Photoshop 浮动选区语义

> 日期: 2026-07-10
> 状态: 待实施
> 取代: `docs/plans/2026-07-10-issue-237-second-move-hole-fix-plan.md` 的 §1 行为假设（"每次 commit 都是终态、二次移动从当前位置重新提取"——该假设经产品确认是**错误**的）。该文档的 §3 mask 同步修复与首帧性能修复仍然有效，是本文的前置。
> 用途: 自包含 handoff。实施者无需本次对话上下文。

## 1. 产品期望行为（Photoshop 浮动选区语义，产品负责人原话转述）

- 有选区时，**第一次**开始移动：把选区内容当成一个临时浮层，从原图层挖走**选区初始位置**的像素（挖一次洞）。
- 之后可以**多次移动**，每次移动只是重新摆放浮层；**绝不**再从图层挖任何内容。把浮层从位置 B 移走时，B 处应露出原本在浮层下面的背景（即"带洞的底图"），而不是新的洞。
- 直到**取消选区**（deselect/Escape/点击选区外/新建选区/切工具等）才把浮层内容合并回原图层。
- Undo 应能逐步回退每次移动，再回退到初始挖洞前。

## 2. 现状与根因（设计问题，非实现笔误）

当前实现是"每次松手都终局提交 + 销毁会话 + 下次重新提取"，与上述语义冲突。三个互相独立的机制强制了逐手势重提取：

1. `src/components/Canvas/useMoveTool.ts:481-496`：GPU commit 成功后无条件 `clearFloatingSelectionSession()`。
2. `src/stores/selection.ts:777-808`：`commitMoveByOffset` 每次 commit 都 bump `selectionMaskBuildId`/`revision`（:799-800），即使不清会话，下一次 `bindFloatingSelectionSession`（`src/stores/floatingSelectionSession.ts:111-124`，按 `sessionId+layerId+revision` 门控）也必然失败、落回全量重提取。
3. `useMoveTool.ts:525-529`：finalize 时 `clearMoveSelectionGpuPreview([sourceId], 'commit-success')` → `releaseTransformSources`，GPU source 纹理被释放，跨手势无从复用。

二次移动重新提取时，GPU `commitTransform` 的 `moveSourceSelectionAndHole` 会在新的源位置再挖一次洞（洞里填透明，而不是恢复浮层下的背景），于是出现"第二次移动把原图层内容又挖走"的 bug。

## 3. 方案选型（已比较，实施推荐方案 A）

### 方案 A（推荐）：会话跨手势持久化 + 每手势幂等重贴

不做"延迟到 deselect 才写像素"的真浮层。**每次松手仍写图层像素**，但写法保证观测行为与 PS 浮动选区完全一致：

- 手势 1（挖洞手势）：与现状相同——`commitTransform` 挖初始位置的洞 + 贴到目标位置；**但 commit 后不清会话、不释放 GPU source 纹理**。同时把本次"目标区域贴之前的 tiles"快照留在会话里（记为 `lastDestBeforeTiles`，GPU tile 级，见 Task 3）。
- 手势 N≥2（重摆手势）：commit = ①用 `lastDestBeforeTiles` 恢复上一次目标区域（"揭掉"上一贴，露出带洞底图）→ ②把浮层贴到新目标位置 → ③捕获新目标区域的 before tiles 存回会话。**全程不再挖洞、不再从图层提取像素。**
- 取消选区：像素早已合并（每手势都写了），drop 只需清会话 + 释放 GPU 纹理，**无像素写入**。
- 图层像素任意时刻都与屏幕一致 ⇒ 导出/保存/缩略图/CPU mirror 全部天然正确，无需任何新集成点。

为什么不选方案 B（真·延迟合并浮层）：需要 idle 状态持续渲染浮层合成（跨手势保活 GPU preview + 全局 selectionMask 槽位竞争）、导出/保存会漏浮层内容需要新合成点、undo 需要全新的"仅偏移"历史条目类型、且差距分析发现至少 3 处 `deselectAll()` 调用点（`App.tsx:890`、`useLayerOperations.ts:213`、`useLayerHistoryNavigation.ts:251,525`）绕过现有 `onBeforeSelectionMutation` 钩子，都要逐一接管。方案 A 全部规避。若未来需要"浮层期间实时改不透明度"之类能力再评估 B。

## 4. 实施任务（方案 A）

### Task 1: 会话生命周期跨手势持久化

- `useMoveTool.ts:481-496`：GPU commit 成功分支**删除** `clearFloatingSelectionSession()`，改为 `upsertFloatingSelectionSession` 更新 `offsetX/offsetY`（累计偏移）与 revision（见 Task 2）。
- `useMoveTool.ts:525-529`：commit-success 路径**不再**调用 `clearMoveSelectionGpuPreview` 释放 source 纹理；改为把 `sourceId` 存入浮动会话，pipeline 的 `activeSessionRef` 保留（或增加 `detachForIdle()` 保留纹理、清空拖拽态）。真正释放只发生在 drop（Task 4）。
- `moveTool/sessionPreparation.ts`：pointerdown 时若 `bindFloatingSelectionSession` 成功，直接复用会话内的浮层内容、初始 bounds、GPU sourceId，**跳过**像素提取与 `captureLayerTransformSource` 重新上传（source 纹理还在 GPU）。

### Task 2: revision 门控修正

- `selection.ts` `commitMoveByOffset`：仍需重建 path/bounds/mask（选区几何确实变了），但把 bump 后的新 `selectionMaskBuildId` **回写进浮动会话的 `revision`**（在 `useMoveTool` finalize 内、commit 与 upsert 同一同步块完成），保证下一次 bind 的 revision 检查通过。
- 用户在浮动期间用套索改了选区形状 → `selectionMaskBuildId` 由选区工具 bump 而会话未同步 → bind 失败 → 触发 drop（合并即为清会话）后按新选区重新开始。这是期望行为，保留。

### Task 3: GPU 重摆 commit

在 `useCanvasGpuMovePreviewPipeline.ts` 的 `commitMoveSelectionGpu` 增加重摆模式（会话手势数 ≥2 时）：

- 复用 `GpuStrokeHistoryStore` 已有的 tile 快照机制：手势 N 的 commit 顺序为 restore(`lastDestBeforeTiles`) → paste(floating @ new offset) → capture 新 dest before tiles。
- restore + paste 的 dirty region = 旧 dest ∪ 新 dest（含既有 padding 语义）。
- **不**设置 `moveSourceSelectionAndHole` 的挖洞行为（挖洞只在手势 1）；shader 参数按"仅贴目标"配置，若现有 `tileTransformComposite.wgsl` 无此模式则加 flag，禁止用"挖透明洞"近似。
- 历史条目仍为 `snapshotMode:'gpu'` 的普通 stroke entry：before = (旧 dest ∪ 新 dest) 的改动前 tiles，after = 改动后。**Undo/Redo 复用现有 `useLayerHistoryNavigation` GPU 分支，不需要新条目类型。**

### Task 4: drop（合并/结束浮动）

- `finalizeFloatingSelectionSession`（`useMoveTool.ts:932-970`）成为唯一 drop 入口：清会话 + `releaseTransformSources([sourceId])` + `setSelectionMask(null)`。无像素写入。
- 触发点沿用现有 `onBeforeSelectionMutation` 接线（`useSelectionHandler.ts:152` 等、Escape：`useKeyboardShortcuts.ts:234-244`）。
- 补接：工具切换（`useMoveTool.ts:227-236` 现只清本地拖拽会话，需加 drop）；`Ctrl+D` 的 `recordSelectionChange` 路径需核实是否经过 `onBeforeSelectionMutation`，未经过则补。
- 因 drop 无像素写入，`App.tsx:890`、`useLayerOperations.ts:213` 等绕过点造成的最坏后果只是纹理/会话泄漏而非内容丢失——仍需在这几处补 drop 调用，作为资源清理。

### Task 5: Undo/Redo 与会话一致性

- 任何命中该 layer 的 undo/redo（`useLayerHistoryNavigation.ts` stroke 分支）执行前，若存在浮动会话则先 drop（资源清理，无像素写入），再按现有 tile 恢复执行。像素结果正确（每手势都是完整 pixel diff）；代价是 undo 后浮动状态结束、下次移动按当前选区重新开始——与 PS "undo 后仍浮动"有细微差异，可接受，需在测试中固化此语义。
- 层切换/层删除同样先 drop（资源清理）。

## 5. 测试要求

单元/pipeline：
1. 手势 2 不调用像素提取、不调用 `captureLayerTransformSource`、不产生挖洞参数；commit 顺序为 restore→paste→capture（mock 断言调用序列）。
2. bind 在 commit 后仍成功（revision 回写生效）；套索改选区后 bind 失败并触发 drop。
3. drop 释放 sourceId 且无 `commitTransform` 调用。
4. undo 前自动 drop；undo 后像素等于手势 N-1 结果（GPU tile history 像素断言）。

e2e（`e2e/move-tool.spec.ts`，替换/加强上一轮新增的"两次移动"用例语义）：
5. 移动 3 次 → 洞只在初始位置一个；中间位置背景完整恢复；最终位置内容正确。
6. 移动 2 次 → Ctrl+Z 一次 = 回到第 1 次移动后的画面；再 Ctrl+Z = 回到挖洞前原图。
7. 移动 2 次 → Ctrl+D → 图层像素与移动后画面一致（drop 无副作用）。
8. 移动 → 切换笔刷工具 → 画面不变、无纹理泄漏（回归首帧性能用例继续 <50ms）。

命令：
```bash
pnpm -s vitest src/components/Canvas/__tests__/useMoveTool.test.ts src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/stores/__tests__/floatingSelectionSession.test.ts --run
pnpm -s playwright test e2e/move-tool.spec.ts --workers=1
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

## 6. 禁止项

- 不得用"挖透明洞"实现手势 ≥2 的旧位置清理——必须恢复 `lastDestBeforeTiles` 的真实背景。
- 不得为中间移动引入"仅偏移"历史条目类型（方案 B 的内容，本方案禁止）。
- 不得回退已合入的 mask 会话同步与首帧性能修复。
- 不得改 Free Transform 的 commit-at-apply 语义；Transform 接管浮动会话时先 drop（本期不做 Transform 浮动化）。
- 保留 `SELECTION_MASK_EDGE_PAD_*`、`MOVE_PREVIEW_DIRTY_PAD=4` 语义（见 `docs/postmortem/2026-02-10-move-selection-preview-clip-corruption.md`）。

## 7. 交付格式

- `status` / `summary` / `verification`（§5 每条命令与结果）/ `correctness`（§5.5-5.8 场景像素结论）/ `next_action` / `retry_command`
