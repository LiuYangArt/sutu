# Eyedropper 拖拽取色首点后中断（2026-07-20）

## 摘要

Eyedropper 可以采到 `pointerdown` 的第一种颜色，但按住拖动时前景色不再更新。第一轮修复只移除了不可靠的 `pressure/buttons` 接触判断，并通过了直接调用 handler 的单测；真实应用仍然失败。最终确认：第一次颜色提交触发 React 重渲染，effect 因回调引用变化执行 cleanup，错误地终止了仍在进行的 eyedropper session。

## 影响

- 鼠标和数位笔都无法获得 Photoshop 式的连续拖拽取色体验。
- 单点取色正常，使问题容易被误判为 pointermove 没有到达。
- handler 级测试通过，造成一次错误的完成判断。

## 症状与取证

真实页面事件序列包含同一 `pointerId` 的 `pointerdown -> pointermove... -> pointerup`，DOM 绑定和 pointer capture 没有中断。第一种颜色提交后，session 的 `active` 状态却在没有 `pointerup`、`pointercancel` 或 `lostpointercapture` 的情况下变为 false。

行为预测也与根因一致：若首点颜色等于当前前景色，Zustand 不触发更新，session 能继续；第一次采到不同颜色并触发重渲染后，旧实现才中断。

## 根因

### 1. effect cleanup 被误当作仅卸载执行

`usePointerHandlers` 的清理 effect 依赖 `invalidateEyedropperSession`。该函数又依赖 controller、取色回调和颜色提交回调。首次 `setBrushColor` 触发 Canvas 重渲染后，这条依赖链可能产生新引用，React 会先执行旧 effect 的 cleanup，于是活动 session 被 invalidate。

核心错误是把“依赖变化时的 cleanup”和“组件真正卸载时的 cleanup”混为一谈。

### 2. 用 `pressure/buttons` 推断活动会话不可靠

旧 pointermove 路径还要求 `pressure > 0 || buttons !== 0`。WebView、数位笔或窗口 fallback 事件可能在有效拖拽中上报零值。活动状态应由已建立的 session、`pointerId` 和明确的结束事件决定，而不是由每个 move 的接触字段重新推断。

### 3. 第一轮测试层级不足

原测试使用稳定 mock，直接调用 hook 返回的 handler，没有模拟首次颜色提交后的真实重渲染和 callback identity churn，因此无法暴露 cleanup 提前执行。

## 修复

- pointermove 只校验活动 eyedropper session 与 `pointerId`，不再依赖 `pressure/buttons`。
- 用 ref 持有最新 invalidate 函数，卸载 cleanup 使用空依赖 effect；callback 更新不再结束活动 session。
- 保留工具切换、`pointerup`、`pointercancel`、`lostpointercapture`、`blur` 的明确收尾。
- 保留 RAF 合并与像素去重，避免连续取色造成无界 readback。

## 回归验证

自动化覆盖：

1. mouse/pen 在 `pressure=0`、`buttons=0` 时仍连续采样。
2. 首次颜色提交后重新 render，并替换采样/提交 callback，session 仍持续到后续 move。
3. pointerId 不匹配和纯 hover 不采样。
4. window fallback 可继续采样。
5. `pointerup`、`pointercancel`、`lostpointercapture`、`blur` 后停止采样。
6. 同像素去重、异步采样 in-flight 时保留最新点。

验证命令：

```bash
pnpm test -- src/components/Canvas/__tests__/usePointerHandlers.test.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --paths "src/components/Canvas/usePointerHandlers.ts,src/components/Canvas/inputSession/pointerToolDispatch.ts,src/components/Canvas/__tests__/usePointerHandlers.test.ts" --json
```

真实页面验证必须包含：选择 Eyedropper，按住跨越至少两个明显不同颜色区域，确认松开前前景色持续变化。

## 经验与防复发规则

1. 宣称交互回归已修复前，至少做一次真实页面/真实桌面窗口验证；handler 单测不能替代完整事件链验证。
2. effect cleanup 默认会在依赖变化时执行。若语义是“仅卸载清理”，必须用稳定 effect，并通过 ref 读取最新回调。
3. 活动 drag session 的所有权由 `pointerId + session state` 决定；接触字段只作为诊断信息，不作为会话存续条件。
4. 对“第一下有效，之后失效”的 React 交互，优先检查第一次状态提交是否引发重渲染，以及重渲染是否触发 cleanup、重建 controller 或清空 ref。
5. 回归测试必须包含触发用户可见状态更新后的 rerender，而不仅是连续调用同一组 mock handler。
6. 验证报告必须区分“单元路径通过”和“用户场景已验证”，不能用前者推断后者。

## 未来排查入口

- 会话控制：`src/components/Canvas/inputSession/eyedropperSession.ts`
- pointer tool 分发：`src/components/Canvas/inputSession/pointerToolDispatch.ts`
- hook 生命周期：`src/components/Canvas/usePointerHandlers.ts`
- 回归测试：`src/components/Canvas/__tests__/usePointerHandlers.test.ts`
- Pointer drag 总规范：`docs/standards/pointer-drag-session-model.md`