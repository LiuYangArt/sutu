# 最后一笔 Spline 自动应用与刷子同步时序复盘

**日期**: 2026-03-14  
**状态**: 已修复并补回归测试  
**问题类型**: 会话提交时序 / 临时工具切换语义 / UI 命中层级冲突

## 问题描述

本轮 `last-stroke spline` 交互升级后，连续出现了三类高频问题：

1. `Spline` 编辑态下，右侧颜色面板等 UI 面板点击失效，鼠标状态常被识别为 transform cursor。
2. 切换工具触发“自动应用 spline”后，结果与手动点“确定”不一致，表现为 `flow/opacity` 视觉偏高。
3. `Alt` 临时吸管与 spline 编辑态冲突：需要保留会话，不应触发自动确定或取消。

## 直接结论

根因是三条链路的语义边界不够清晰：

1. Overlay 根层过度拦截 pointer 事件，导致画布外层 UI 误命中。
2. 自动应用触发点与 brush live sync 同时发生，提交时用了错误的 `renderBrushSnapshot`。
3. “工具切换=自动提交”的规则没有区分“永久切换”与 “Alt 临时吸管”。

正确策略：

1. Overlay 根层不接管事件，只让 spline 可交互元素接管。
2. 仅当当前工具仍等于 spline 会话原始工具时，才允许 brush snapshot 同步到 session。
3. 工具切换默认自动 `commit`，但临时 `Alt eyedropper` 必须豁免。

## 修复策略

### 1) UI 命中与 cursor 语义修复

在 `StrokeSplineOverlay`：

- 根层改为 `pointer-events: none`，并下调层级，避免覆盖全局面板。
- `svg` 与 spline 内工具条保留 `pointer-events: auto`。
- 移除根层全局 `onPointer* stopPropagation`，仅在实际交互节点阻断冒泡。

这确保 spline 编辑交互可用，同时 UI 面板保持正常响应。

### 2) 自动应用与手动确定结果对齐

在 `useLastStrokeSplineSession` + `useCanvasSplineSession`：

- 工具切换时，默认走 `commitSession()`（替代原 `cancelSession()`）。
- 图层变化仍走取消，保持安全边界。
- 新增临时吸管豁免信号，防止 Alt 切换触发自动提交。
- 收紧 brush live sync 条件：只有当前工具仍是会话捕获工具时才同步 `renderBrushSnapshot`。

这样自动应用时使用的刷子参数与手动点“确定”一致，不再出现 flow/opacity 串值。

### 3) Alt 临时吸管状态收口

在 `useAltEyedropper`：

- `keyup` 时无论是否恢复工具，都会清理临时 `previousToolRef`。
- 避免临时状态残留，防止后续工具切换被误判为 Alt 临时态。

## 回归测试补充

新增/更新测试覆盖关键链路：

1. `useLastStrokeSplineSession`：
   - 切换到其他工具时自动提交；
   - Alt 临时吸管激活时不提交不取消。
2. `useCanvasSplineSession`：
   - 工具切换自动提交时，不应被切换后工具配置覆盖 `flow/opacity`。
3. `useAltEyedropper`：
   - 手动切工具后 Alt 抬起，临时状态应被清空。

## 经验沉淀

1. 会话型编辑功能里，“提交触发”和“实时配置同步”必须明确先后与隔离条件。
2. 任何带“临时切换”语义的工具（如 Alt 吸管），都要有显式状态位，不能仅靠 `currentTool` 推断。
3. Overlay 设计默认“最小命中面”，不要让根层接管整屏事件。
4. 自动应用必须和手动确定共用同一提交快照语义，否则用户会感知为“不可信”。
5. 这类问题必须补 hook 级别回归测试，避免仅靠手测重复回归。

