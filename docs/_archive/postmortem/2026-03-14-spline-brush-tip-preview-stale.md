# Spline 替换预览使用上一次 Brush Tip（2026-03-14）

## 问题现象

在 `last-stroke spline` 编辑会话中：

1. 长按进入 spline 模式后切换主笔刷 tip。
2. “替换 stroke”预览阶段仍显示上一次选中的 tip。
3. 点击“确认”应用后，最终结果又是当前 tip，视觉上表现为“预览错、提交对”。

## 影响范围

- 模块：`src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts`
- 影响路径：spline 会话内的预览重建（`renderSyntheticStrokePreview`）
- 不影响：提交后的最终落笔（`applySyntheticStroke`）

## 根因分析

根因不是 brush state 未更新，而是 **状态写入时序**：

1. `syncRenderBrushSnapshot` 在检测到 brush 变化后，先调用 `updateState(...)`。
2. 紧接着调用 `schedulePreviewRebuild()`。
3. 预览重建读取的是 `stateRef.current`，在该时点可能仍是旧快照，导致首帧预览用到旧 tip。

这属于“异步状态更新 + 立即消费”的竞态窗口问题。

## 修复方案

把 `syncRenderBrushSnapshot` 改为：

1. 先使用 `commitState(...)` 同步更新 `stateRef.current`（含 `renderBrushSnapshot` 和 `sampledPreviewPoints` 清空）。
2. 再调用 `schedulePreviewRebuild()`。

这样预览重建第一次读取到的就是最新 brush 快照，避免“滞后一拍”。

## 代码简化（本次顺带）

- 保持 `syncRenderBrushSnapshot` 的判定路径不变，仅收敛到“单次同步写入 + 单次调度”。
- 去掉了不必要的异步状态窗口，逻辑更直接，阅读成本更低。

## 回归测试

新增用例：

- `src/components/Canvas/__tests__/useLastStrokeSplineSession.test.ts`
- 用例名：`uses the newly committed brush snapshot in the first rebuilt preview frame`
- 断言：brush 快照同步后，第一次触发的 `renderSyntheticStrokePreview` 即使用新 tip。

## 验证结果

- `pnpm typecheck` 通过
- `pnpm test` 通过
- `code-change-verification --profile standard` 通过（含 file-size guardrail warning）

## 经验沉淀

1. 任何“会话 ref + React state”双轨结构，若后续逻辑立即消费 ref，优先使用同步提交路径。
2. 预览链路要重点防“首帧旧状态”问题，这类问题最容易被用户感知为“切换不生效”。
3. 这类竞态必须用针对性的回归测试锁定“第一次重建”语义，避免未来重构回退。
