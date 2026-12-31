# 2026-03-04 Classic Shift+Click 不稳定复盘：Click/Drag 猜测状态机导致边界抖动误判

## 结论

Classic 模式下 Shift+Click 不稳定的主因不是 WinTab 没有数据，而是前端交互状态机把“点击”和“拖拽”做了延迟二分类：

1. pointerdown 不立即出线，先进入 click 候选（defer）。
2. move 期间一旦位移超过取消阈值，候选被清除（`defer_click_cleared`）。
3. pointerup 再决定补 click 段还是走 drag 收尾。

该设计在数位板轻微抖动和时序波动下，容易在阈值附近误切到 drag 分支，造成“偶发点不出”。

本次修复改为：**不猜 click/drag**，`Shift+Click` 在 pointerdown 即构建直线，后续若出现真实拖拽再进入锁轴扩展。

---

## 现象

用户反馈：

1. 相比 Ruler，Classic 的 Shift+Click 偶发不稳定。
2. 同样动作有时会命中 click，有时会变成 drag 收尾。
3. 体感是“好一些了，但没完全好”。

---

## 证据（ClassicShiftDiag）

关键失败链路：

1. `pointerdown.classic_arm`
2. `move.threshold_crossed`
3. `move.defer_click_cleared (exceeds_click_cancel_threshold: true)`
4. `pointerup.classic_drag_tail_constrained`

并伴随 `queued_tail_points_after: 0` 的样本，说明 pointerup 阶段未再构建 click 段。

关键成功链路：

1. `pointerdown.classic_arm`
2. 多次 `move.skip_until_drag_threshold`
3. `pointerup.classic_click_segment_built`

失败与成功只差在阈值边界抖动是否触发 `defer_click_cleared`，符合“二分类状态机敏感”的判断。

---

## 根因

旧实现中，Classic Shift 走的是“延迟提交 + pointerup 决策”路径：

1. pointerdown 对 click 候选场景可不入 seed 点（延迟到 pointerup 补段）。
2. move 期间持续检查 click-cancel 阈值并可永久清除候选。
3. pointerup 依据候选状态分叉：
   1. 候选存在 -> `classic_click_segment_built`
   2. 候选不存在 -> `classic_drag_tail_constrained`

这使得“是否画出点击直线”依赖于中途阈值判定，而非用户的主观操作意图。

---

## 修复

文件：`src/components/Canvas/usePointerHandlers.ts`

1. `classic + shift + anchor` 时，pointerdown 立即构建初始线段（anchor -> down）。
2. 去除 pointerup 的 click/drag 猜测分支，不再在 pointerup 生成 click segment。
3. move 仅负责“是否已进入拖拽扩展”，不再决定是否允许 click 补段。
4. pointerup 统一收尾：
   1. 若已拖拽，按锁轴约束尾点。
   2. 若未拖拽且已有初始段，丢弃重复 tail，避免重复终点。
5. native pump fallback 同步到同一语义，避免双路径行为不一致。

文件：`src/components/Canvas/__tests__/usePointerHandlers.test.ts`

1. 将旧的“pointerup 才补 click 段”断言改为新语义。
2. 新增“pointerdown 即构建 classic 初始段”回归用例。

文件：`src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`

1. 保留 native pointerup 偏移场景回归，确保 WinTab 下尾点选择不回退。

---

## 验证

自动化：

1. `pnpm -s vitest run src/components/Canvas/__tests__/usePointerHandlers.test.ts`（22/22）
2. `pnpm -s vitest run src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`（1/1）
3. `pnpm -s typecheck`

用户复测：

1. 用户确认“ok 了”。

---

## 经验沉淀

1. 对“输入不稳定”类问题，优先减少状态机分叉，而不是不断调阈值。
2. 用户可感知语义应尽量前置：点击是否出线应在 pointerdown 决定，而非 pointerup 猜测。
3. 同一交互语义必须在 DOM 路径与 native fallback 路径保持一致，否则会出现“某些机型/时序才复现”的隐性分叉。
4. 诊断日志应围绕“分叉点”设计（arm / threshold_crossed / defer_cleared / finalize），比泛化日志更快定位根因。
