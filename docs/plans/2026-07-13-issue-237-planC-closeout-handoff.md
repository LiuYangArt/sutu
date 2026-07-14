# Issue #237 方案 C 收尾 handoff（浮动选区移动：剩余 5 项）

> 日期: 2026-07-13
> 基线 commit: `a4463d0c`（Plan C T1+T2+T3 已提交）
> 总计划: `docs/plans/2026-07-11-issue-237-krita-style-floating-move-plan.md`（§6 禁止项对本文全部生效，尤其：不得调大预算数字、不得恢复逐手势提交）
> 用途: 自包含。执行者无需其它上下文，按 R1→R5 顺序实施，每项独立可验收。

## 当前已验证状态（不要重做）

- `pnpm -s exec tsc --noEmit` 干净；5 个单测文件 59 tests 全绿。
- e2e：`move-floating-large.spec.ts` 2/2 过（10 连移对齐+预算降级；12 会话逐会话 undo）；`move-tool.spec.ts` 5/6 过。
- 架构：挖洞一次/松手零像素零历史/idle 浮层叠加/锚定触发点接线/预算淘汰降级 均已落地。

## R1: 浮动期间 flatten/export 缺浮层（有失败测试实锤，最优先）

**证据**：`e2e/move-tool.spec.ts:644` "commits two consecutive lasso moves without duplicate source content" 红。该用例连续 3 次 dragMove **不取消选区**后，经 `__getFlattenedImageDataRaw`/`__getFlattenedImage` 采样平铺像素（`waitForSamplesToMatchReference`，:380 超时）。方案 C 下此时内容尚在浮层、图层上只有洞 → 平铺结果缺浮动内容。
**修复方向（对齐 Krita 的 forced merge）**：所有平铺/导出/readback 入口（`useCanvasGpuDisplayAndExportHelpers.ts`、`useGlobalExports` 的 flatten API、快照/保存路径）在存在活动浮动会话时：优先"临时合成浮层后再读"（不打断用户的浮动状态）；若实现成本高，退而求其次"先强制 anchor 再读"（Krita 语义，用户浮动状态结束，可接受）。二选一后在报告中说明选择理由。
**验收**：该用例转绿，且新增单测：浮动状态下调用 flatten API，结果包含浮层内容。

## R2: 拖动中蚂蚁线与内容偏移（用户真机复现）

**症状**：移动时内容位置正确，但选区蚂蚁线偏移；（历史上出现过反向症状——内容偏移框正确——说明两者偏移源仍未统一）。
**嫌疑**：`SelectionOverlay` 消费 `selectionMovePreview` store 的 transient offset 时，与"选区 path 已在上次锚定/commitMoveByOffset 更新过"叠加双计；或手势 ≥2 时 transient offset 基准仍含上一手势累计量。排查 `src/stores/selectionMovePreview.ts`（注意其中 `baseOffsetX/baseOffsetY` 字段的语义）、`SelectionOverlay.tsx` 的 offset 应用、`useMoveTool` 写入 offset 的时机。
**修复要求**：内容渲染（GPU transform）与蚂蚁线（overlay translate）必须消费**同一个来源**的当前总偏移；禁止各自累计。
**验收**：e2e 大文档用例中已有对齐断言的基础上，新增"拖动中蚂蚁线 bounds 中心 == 浮层内容色块中心"断言（手势 1 与手势 3 各断言一次）；用户手测确认。

## R3: 蚂蚁线在画布边缘被裁切（用户真机复现）

**症状**：内容移到画布边上时，蚂蚁线被画布边框切掉，与内容不匹配；移回后选区形状应完整恢复。
**嫌疑**：`selection.ts` 的 `commitMoveByOffset`（或路径重建/`clampRect` 类逻辑）把选区 path/bounds 硬 clamp 到画布内。正确语义（PS/Krita）：选区几何允许超出画布，仅渲染时裁剪显示，几何本身不销毁。
**验收**：e2e 新增"移出边缘 200px 再移回原区域"用例：全程蚂蚁线 bounds 与浮层内容一致，回来后选区形状与初始一致（path 点数/包围盒断言）；洞与内容像素正确。

## R4: 核实预算治理的两个收尾

1. 确认 384MB 最小预算 hack 已回滚（`GpuStrokeHistoryStore.ts` 恢复 `resolveGpuHistoryBudgetBytes` 原始逻辑；若未回滚则回滚）。
2. 核实淘汰降级的单测覆盖：淘汰顺序 = undo 栈老→新；降级条目 undo 走 CPU 分支且像素正确；"20 个连续会话 usedBytes 有界"断言存在且通过。缺哪条补哪条。

## R5: 最终验收矩阵

```bash
pnpm -s exec tsc --noEmit
pnpm -s vitest src/components/Canvas/__tests__/useMoveTool.test.ts src/stores/__tests__/floatingSelectionSession.test.ts src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/gpu/layers/GpuStrokeHistoryStore.test.ts src/App.floatingSelectionAnchors.test.ts --run
pnpm -s playwright test e2e/move-tool.spec.ts e2e/move-floating-large.spec.ts --workers=1
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
pnpm check:all
```

全绿后人工验收脚本（报告中原样列出请用户执行）：4000x4000、3 图层，最上层套索移动 20+ 次（含移出画布边缘再移回、中途 Esc、Ctrl+D、undo 数步）；期望：蚂蚁线始终贴合内容、无 console 报错、Ctrl+D 后内容落位、undo 一步回退整个会话。

## 禁止项（重申 + 本文新增）

- 不得调大任何预算数字；不得恢复逐手势像素提交/逐手势历史。
- R1 若选择"强制 anchor"方案，不得静默——需要在 perf-diag 事件中记录 anchor 原因 'flatten-forced'。
- 不得修改 `e2e/move-floating-large.spec.ts` 已通过断言来"适配"新改动；它们是安全网。
- `playwright-report/`、`debug-move.mjs`、`e2e/move-repro2.debug.spec.ts` 不得入库（最后两个可直接删除）。
- 单文件 1000 行红线：`useMoveTool.ts` 已接近，新逻辑放 `moveTool/` 子模块。

## R6: 手势 1 预览路径与手势 2+ 归一（2026-07-13 review 新增，用户真机症状：仅首次移动预览错）

**症状**：第一次移动手势的预览渲染错误，第二次起正常。基线 commit `7b0ead0b`，全部测试绿（现有 e2e 只断言了手势 2+ 的对齐——这正是漏网原因）。

**根因（已 review 确认，非竞态）**：手势 1 与手势 2+ 是两条结构不同的预览路径：
- 手势 1 全程 `reused=false`（`moveTool/gpuTranslationTransform.ts:19-42`）→ `moveSourceSelectionAndHole=true` + `sourceBoundsSpace='canvas'`，shader 每帧重算挖洞（`tileTransformComposite.wgsl:214-266`），mask 用**全文档尺寸**的 `selectionBefore.selectionMask`（`moveTool/resolveMoveGpuSelectionMask.ts`）。
- 手势 2+ `reused=true` → 关挖洞 + `'source-local'` + 裁剪到 bounds 的 `selectionData.maskCanvas`。
全文档路径上的尺寸/padding/坐标偏差只在手势 1 显形。时序无问题：prepare 无 await、source 捕获先于挖洞、gpuReady 前无 CPU 兜底帧。

**修复要求（结构归一，不许打补丁式修坐标）**：
1. prepare 时把 `selectionBefore.selectionMask` 裁剪为 bounds 局部 mask（含既有 edge padding 语义），手势 1 的**预览**从首帧起就走与手势 2+ 完全相同的 `'source-local'` + `moveSourceSelectionAndHole=false` 路径。
2. 挖洞仍只在会话开始执行一次（`commitGpuMoveInitialPlacement` 的一次性 commit 可保留 canvas-space 模式，因为它不是每帧路径）。
3. 归一后 `resolveMoveGpuSelectionMask` 的双分支应消失或只剩"裁剪来源"差异；`gpuTranslationTransform` 中 `reused` 对渲染模式的分叉删除。
4. 新增手势 1 专属断言（e2e）：手势 1 拖动首个 rAF 后采样浮层内容中心 == 源内容色；平移后内容随动且原位置无残影/重影；同一断言同时跑手势 2 作对照。
5. 保留 `[move-diag]`：prepare 时输出两路径的 mask 尺寸/sourceBounds/模式，便于回归定位。

**验收**：R5 全量矩阵 + 新断言绿；用户手测第一次移动预览正确。

## R7: 锚定后 undo 删除选区与内容（2026-07-13 用户真机 + review 定位，三个缺陷）

**症状**：移动并锚定后按 undo，选区和内容被直接删除（图层剩洞、内容无处可寻），而非回到使用选区工具前的状态。

**缺陷 7a — selectionBefore 逐手势漂移（高置信）**：`moveTool/sessionPreparation.ts:117` 共享会话分支（手势 ≥2）每次都 `createSnapshot()` 当前选区（已被前几次手势移动过），并经 `useMoveTool` commit 路径（约 :434-450 `persistSharedSelectionSession`）覆写会话里的 `selectionBefore`；`finalizeMoveFloatingSelectionSession.ts:163` 推入历史的因此是"最后一手势前"而非"会话开始前"的选区。
**修复**：`selectionBefore` 只在真正的会话开始（无共享会话的首次 prepare，对照 :209 的正确做法）捕获一次，存入 `FloatingSelectionSession` 并在后续手势原样透传，共享分支禁止重新 `createSnapshot()`。

**缺陷 7b — 挖洞 tiles 无 after 快照 → redo 破洞**：`canvasRuntime/gpuMoveInitialPlacement.ts:74-81` 挖洞的 `commitTransform` 未传 `historyCapture`，洞区 tiles 的 `afterTexture` 永为 null；`applyHistoryTiles`（`GpuCanvasRenderer.ts:1729`）把 null 当"清为透明"，redo 时洞区被清空而非恢复为挖洞后状态。
**修复**：挖洞 commit 后对同一 dirtyRect 显式 `captureLayerHistoryTiles(phase:'after')`（或给该 commitTransform 传 historyCapture）。回归测试：anchor 后 redo 的像素 == 锚定时刻像素。

**缺陷 7c — anchor 失败时回滚失效 + 快照被销毁（与用户症状最吻合的路径，需先复现确认）**：`finalizeMoveFloatingSelectionSession.ts:141-154` 中 `anchorMoveSelectionGpu` 返回 null 时调用 `discardMoveSelectionGpuCommit` → `historyStore.apply(entryId,'undo')`，但此时 entry 仍在 `activeStrokes`（未 finalize），`apply` 只读 `committedEntries`（`GpuStrokeHistoryStore.ts:321`）→ 像素零回滚，随后 `discardStroke` 把本可恢复原图的快照纹理销毁——结果正是"洞在、内容丢、无历史可 undo"。
**修复**：为"未 finalize"情形提供读取 active entry beforeTexture 的回滚方法，回滚成功后再 discard；同时排查 `finalizeMoveFloatingSelectionSession(` 所有调用点是否静默吞错（有则补上下文上报）；在 `anchorMoveSelectionGpu` 返回 null 处加 `[move-diag]` 日志。**实施前先加日志真机复现一次，确认 7c 是否为用户症状的实际触发路径**，报告中写明结论。

**验收**：
1. 新 e2e（用户复现原样）：套索 → 移动 1 次与多次两个变体 → Ctrl+D 锚定 → undo 一次 → 断言像素 == 移动前原图 且 选区 == 移动前选区（bounds/path）；redo → 像素 == 锚定后状态。
2. 强制 anchor 失败的单测：图层像素回到挖洞前原图。
3. R5 全量矩阵回归绿。

## R8: 浮动中直接 Ctrl+Z 丢内容 + 锚定/首移闪烁（2026-07-13 二轮真机反馈）

**背景**：R7 实施后全部 11 个 e2e 绿（含"锚定后 undo 恢复"用例），但用户真机 Ctrl+Z 仍丢内容。差异分析指向用例流程与真实操作不一致。

**缺陷 8a — undo-while-floating 竞态（先复现再修）**：e2e 是"Ctrl+D 锚定 → undo"；用户是"移动后不取消选区直接 Ctrl+Z"。该路径靠 T2 的"undo 前强制锚定"接线。若锚定的历史条目入栈发生在 undo 处理器读取 undo 栈**之后**（异步/微任务次序），undo 会弹出**上一条无关条目**（如绘制该内容的笔画条目 → 内容凭空消失），move 条目随后才压栈。
**修复要求**：undo/redo 命令处理器在读取历史栈前**同步完成**强制锚定（含历史入栈）；所有 await 后必须重新读取栈顶。锚定入栈与 undo 消费之间不允许让出事件循环。
**测试要求（先写，先证明红）**：新 e2e"移动后不 Ctrl+D 直接单次 Ctrl+Z"→ 断言恰好回退本次移动（像素==移动前原图、选区==移动前）且 undo 栈顶弹出的就是 move 条目；再一次 Ctrl+Z 才回退更早的绘制。**同时修正 `undoOneStrokeEntry` 辅助函数**：禁止"连续 undo 直到 stroke"的容错写法（掩盖栈污染），改为断言栈顶类型。

**缺陷 8b — 锚定与首移的无浮层闪帧**：Ctrl+D 锚定时内容闪一下再落位；首次移动偶发闪一下。两者同类：图层 tile 变更（merge/挖洞）与浮层 overlay 的挂载/拆除之间漏出了一帧无浮层合成帧被 present。
**修复要求**：锚定 = "merge 提交 + 浮层拆除 + 重合成"原子化：merge 的 GPU submit 与拆除后的首帧合成在同一 rAF 内完成，期间由 markLayerDirty/CPU-sync 触发的中间合成必须被抑制或仍带 overlay 渲染。首移同理：挖洞提交与首帧 overlay 渲染之间不允许出现无 overlay 的 present（若已有同帧保证，排查偶发路径：如 pointerdown 与 prepare 之间被其它 dirty 触发的合成）。
**测试要求**：e2e 在锚定当帧与后一帧分别截图采样，內容位置像素不得出现"消失又出现"（两帧都必须等于最终值或浮层值，不允许背景值）；首移同法采样挖洞区。

**验收**：8a/8b 新用例先红后绿；R5 矩阵全绿；用户手测三个症状消失。

## R9: undo 偶发清空整块 tile + 首移预览偶发不可见（2026-07-13 三轮真机反馈）

**缺陷 9a — null 快照语义歧义导致 undo 清 tile（已核实代码，类缺陷）**：
`GpuCanvasRenderer.applyHistoryTiles`（约 :1714-1744）把 `item.texture === null` 一律拷贝为 `transparentLayerTexture`。null 有两义：①tile 变更前不存在（透明正确）②tile 被 commit 写入但 before 从未捕获（undo 时该 tile 内容被错误清空）。`GpuStrokeHistoryStore.apply`（:317-328）只对 redo 做了 null 防护，undo 无防护。捕获集（`captureLayerHistoryTiles` 按 dirtyRect 圈定）与写入集（`commitTransform` 自身 bucketing 含 padding）在 tile 边界处可能不一致 → 偶发"写过未捕获"的 tile → undo 整块清空。与用户"Ctrl+Z 有时让一块 tile 消失"吻合。
**修复要求（按序全做）**：
1. 统一捕获与写入的 tile 集：优先方案——删除按 dirtyRect 的 before 预捕获，统一依赖 `commitTransform({historyCapture})` 的逐写入 tile `captureBeforeTile`（写哪个捕哪个，天然一致）；挖洞 commit 同样走 historyCapture。若保留预捕获，必须从同一个 bucketing 函数派生 tile 集并加单测断言两集合相等。
2. 快照结构区分两义：`texture:null` 仅允许表示"captured-as-nonexistent"（捕获时 tile 不存在，显式记录）；"未捕获"的 tile 不得进入 apply payload——apply 前发现 entry 写入集里有未捕获 tile 时，undo 与 redo 一样拒绝 GPU 路径（回退 CPU 分支）并打 `[move-diag]` 错误。
3. 单测：构造"commit 写入集 > 捕获集"的场景断言 undo 不清 tile（修复前红）；构造"tile 原本不存在"场景断言 undo 正确清为透明。
4. e2e：选区 bounds 精确压在 512 tile 边界（如 bounds 起止取 510~514 之间多组值循环）移动+锚定+undo，断言无 tile 级内容丢失。

**缺陷 9b — 首次移出预览偶发不可见（需仪器化复现）**：
症状：第一次移动手势有时整个浮层预览不可见（内容消失，松手后恢复正常与否需记录）。偶发性提示与 9a 同类的时序/集合边界问题或 R8b 闪帧抑制的过度抑制。排查顺序：
1. 给 prepare→首帧 overlay 的每一步加 `[move-diag]`（source capture 尺寸、mask 上传、首帧 renderTransform 返回值、被抑制的合成帧计数）。
2. 检查 R8b 的"中间合成抑制"是否可能吞掉首帧 overlay 本身（抑制窗口关闭条件）。
3. 检查 source capture 与 mask 部分上传（bounds 裁剪）的完成次序；捕获到空 alpha 的 source 会导致整层浮层不可见。
4. e2e：同一场景循环 10 次首移手势，逐次断言首个 rAF 后浮层中心像素非背景色（偶发 bug 需要循环放大）。

**验收**：9a 单测/e2e 先红后绿；9b 循环用例 10/10 绿；R5 矩阵全绿；用户手测两症状消失。

## R10: 主动风险清单（2026-07-13 双代理地毯审查产出，非用户报障）

两份审查：①三类缺陷生成器（双路径/集合不一致/异步次序）扫全子系统；②浮动状态 × 全应用操作交互矩阵。已排除 R1-R9 覆盖项。按优先级：

### P0（修 R9 时一并确认）
- 审查确认 R9 两个 HIGH 机制在当前树**均未修**：`GpuStrokeHistoryStore.apply` undo 方向无 null 防护（:317-328）；`commitGpuMoveInitialPlacement`（gpuMoveInitialPlacement.ts:53-83）仍是"dirtyRect 预捕获 + 无 historyCapture 的 commit"旧模式（锚定路径已改对，挖洞路径漏改）。按 R9 §1/§2 原文执行即可，两处都要。

### P1（真实用户可撞到的未接线出口）
1. **图层不透明度/混合模式/重排未锚定**：`LayerPanel/index.tsx` 的 `safeSetLayerOpacity`（约 :346-357）、`safeSetLayerBlendMode`（:364-375）、`moveLayer/moveLayers`（:564-566）直接改 store，全文件零 `onBeforeCanvasMutation` 调用。浮动中改这些 → 底图在浮层下被改变，锚定时合成错误。修复：三处补 anchor 钩子（对照 `useLayerStackOperations.ts:88,230` 的 remove/merge 写法）。
2. **选区 invert/grow/shrink/feather 未验证**：`registry.ts` 只见 selectAll/deselectAll 走 `runSelectionMutation`；invert/修改类命令未 grep 到（可能命令 id 不同或不存在）。执行者先确认这些命令是否存在，存在则必须包 `runSelectionMutation`，并加单测。
3. **取色器采样不含浮层**：`usePointerHandlers.ts:619-636` 从 CPU `composite()` 取色，浮动内容只在 GPU overlay → 取到浮层底下的颜色。与 R1 同根不同址。修复：浮动时取色走含浮层的合成（或复用 R1 的临时合成方案）。
4. **【已确认真 bug·数据丢失级】保存/自动保存的逐图层导出不含浮层**：`fileRawSave.ts:215-224 collectRawLayerImages` → `__getLayerImageDataRaw`（`useGlobalExports.ts:758-761`）直调 `exportGpuLayerImageData`，**无** `finalizeFloatingSelectionForReadback`（对比：flatten 路径 :819-831 已接 R1 修复）。浮动中手动保存或**自动保存**触发 → 存盘的 .sutu/PSD/ORA 该图层只有洞、内容丢失。手动/自动/raw-fallback 三路共用此函数，单点修复：该入口先走与 flatten 相同的强制合并。验收：浮动中保存 → 重新打开文件内容完整（单测 + e2e）。
5. **【已确认真 bug】画布 resize 未锚定**：`useLayerOperations.ts:215-261 handleResizeCanvas` 全文件无任何 anchor 符号引用（此前 T2 声称已接线，实际未接）。浮动中 resize → 浮层内容被静默丢弃 + 会话残留指向失效尺寸。修复：resize 入口先 anchor；验收含"浮动中 resize → 内容已合并且位置正确"。
6. **浮动中复制读到陈旧 CPU 镜像**：`useLayerAssetOperations.ts:211-303 handleCopyActiveLayerImage` 直接读 `renderer.getLayer().canvas`，无 GPU→CPU sync 也无浮层合并 → 复制到的是挖洞前/不含浮层的旧内容。修复：复制前 sync + 含浮层合成（或强制 anchor）。
7. **分数缩放舍入分歧（1px 级）**：mask 侧 floor-only（`sessionPreparation.ts:237-238`）vs GPU 目标矩形 floor+ceil（`gpuTranslationTransform.ts:25-28`），56% 缩放下右/下边缘可差 1px。统一舍入策略 + 分数缩放 e2e。

### P2（防御性 + 结构加固）
5. **GPU device lost / 标签页切换无防御**：全应用无 devicelost 处理；`visibilitychange` 只 flush 草稿。浮动会话的 GPU-only 状态（source 纹理、active 历史条目）在设备丢失时不可恢复。最低要求：devicelost/blur 时强制 anchor（或降级保存浮层到 CPU），并打诊断。
6. **`upsertFloatingSelectionSession` 可在上一会话 finalize 中途无条件覆写 currentSession**（floatingSelectionSession.ts）——R8a 同类竞态温床。加状态单调性断言（active→finalizing→closed 不可逆）+ 重入测试。
7. **`selectionMovePreview` 单一写者无保护**（:12-28）：第二会话可在第一会话清理前 beginPreview。加 generation counter 或断言测试。
8. **隐含不变量补测试**（无需改实现）：每个 `commitTransform` 调用点捕获集==写入集；`gpuHistoryEntryId!=null` ⇒ 条目存活于 active/committed 之一；`discardMoveSelectionGpuCommit` 的 applyActiveStroke/apply 两读路径互斥命中。

### 结构性结论（供决策，非本文任务）
交互矩阵审查同时确认：画笔/填充/渐变/自由变换/双输入路径/视图变换的接线都正确。P1/P2 的共同根源是"触发点靠调用方自觉、原始 store 方法可绕过"——建议 R10 清零并稳定一周后执行移动会话状态机重构（单一状态宿主 + store 层集中拦截），当前 11+ 像素级 e2e 为安全网。

## R11: undo 像素不恢复但选区被清 + 闪烁仍在（2026-07-13 四轮真机反馈，基线 `13e5c033`）

### 症状
1. Ctrl+Z：选区消失，但内容**留在移动后位置**（像素完全没回退），且闪一下。
2. 首次移动与 Ctrl+D 的闪烁（R8b）依旧存在——两轮修复无效，禁止再盲修（见下方仪器化要求）。

### 缺陷 11a — undo GPU 恢复被拒后 fallback 无效 + 选区/像素恢复不原子
已核实现状：R9 防护已落地（`GpuStrokeHistoryStore.countMissingApplySnapshots` 按 `beforeCaptured` 拒绝，`useLayerHistoryNavigation.ts:132-159` 有 `gpu-apply-rejected` fallback 分支）。新症状链假设（按序验证）：
1. **为什么被拒**：怀疑与 `29ec5a6c`（empty tiles 快照修复）相关——变更前不存在的 tile（目标区域原本透明，多图层场景常见）若 `beforeCaptured=false` 而非"captured-as-nonexistent"，任何覆盖空白区的移动都会导致整条 undo 被拒。要求：在 `gpu-apply-rejected` 处打 `[move-diag]`，输出 missing tile 坐标与 entry 全量 tile 的 captured 状态，真机/e2e 复现取证。
2. **为什么 fallback 没恢复像素**：检查该 fallback 分支实际做什么——若是"从 CPU 镜像重同步"，则锚定后 CPU 镜像本身已是移动后内容，fallback 等于 no-op。fallback 必须能真正恢复（如 entry 附带 CPU before 快照），否则宁可在拒绝时报错并保持历史条目未消费。
3. **原子性**：`selectionBefore/After` 的应用必须与像素恢复同成败——像素恢复被拒/失败时不得单独应用选区快照、不得弹栈（当前"选区消失+像素不动"就是非原子的直接证据）。
4. 修复语义：变更前不存在的 tile 必须记录为 captured-as-nonexistent（`beforeCaptured=true` + null 纹理 = 恢复时清为透明），与"漏捕获"严格区分——这是 R9 §2 的原始要求，检查 `29a6...` 是否只改了计数未改捕获。
5. 测试：多图层 + 目标区域为空白的移动 → 锚定 → undo（修复前应复现"拒绝+不恢复"）；undo 后像素==移动前 且 选区==移动前；redo 对称。

### 缺陷 11b — 闪烁需仪器化后再修（第三次，流程强制）
两轮"原子化"修复无效说明改的不是真正漏帧的位置。本轮要求：
1. **先测量**：在 GPU present/合成入口加帧计数诊断（浮动会话活动期间，每帧记录"是否含 overlay transform"），e2e 用逐 rAF 截图循环（首移 10 次、Ctrl+D 10 次）抓到无 overlay 帧的确切时机（哪个调用栈触发的合成）。把触发源写进报告。
2. 复现证据（无 overlay 帧的来源调用栈）在手，才允许改代码；修复后同一 e2e 断言 0 无 overlay 帧。
3. 若发现漏帧源自 CPU-sync/thumbnail 等异步回调触发的合成，修复应在合成调度层判断"浮动会话活动 → 必须带 overlay 渲染"，而不是继续在各触发点打补丁。

**验收**：11a e2e 先红后绿；11b 帧计数 0 漏帧；R5 矩阵全绿；用户手测两症状消失。

## 交付格式

`status` / `summary`（R1-R10 各自结论）/ `verification`（每条命令+结果）/ `correctness`（R9/R10 新断言先红后绿的证据）/ `next_action` / `retry_command`
