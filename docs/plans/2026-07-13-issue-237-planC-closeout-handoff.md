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

## 交付格式

`status` / `summary`（R1-R6 各自结论）/ `verification`（每条命令+结果）/ `correctness`（R1 测试转绿、R2/R3/R6 新断言、R4 两项核实）/ `next_action` / `retry_command`
