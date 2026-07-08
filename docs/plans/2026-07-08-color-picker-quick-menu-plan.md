# Color Picker 快捷菜单计划

> Date: 2026-07-08
> Status: Draft
> Scope: Ctrl + Space 在当前鼠标位置弹出 Color Picker 快捷面板。

## 需求结论

新增一个画布级 Color Picker 快捷菜单：

- 按 `Ctrl + Space` 打开。
- 若已打开，再按 `Ctrl + Space`：移动到当前鼠标 cursor 位置重新打开，不关闭。
- 位置规则复用 Brush Quick Panel：以 cursor 为锚点居中，贴近窗口边缘时防溢出。
- 面板样式复用画笔右键快捷菜单外壳。
- 面板内容复用现有 `ColorPanel`，不重写取色逻辑。
- 选中颜色后保持打开。
- 点击面板外关闭；`Esc` 关闭。
- 面板内 pointer 交互必须阻止画笔画到画布上，使用和 Brush Quick Panel 同一套 canvas input lock 规则。

## 当前系统

相关路径：

- `src/components/Canvas/BrushQuickPanel.tsx`：右键画笔快捷面板、拖动、尺寸、canvas input lock。
- `src/components/Canvas/brushQuickPanelPosition.ts`：cursor 锚点定位与窗口边缘 clamp。
- `src/components/Canvas/canvasUi/useCanvasUiInteractions.ts`：画布右键菜单状态与关闭逻辑。
- `src/components/Canvas/canvasUi/CanvasSurface.tsx`：Canvas 内 overlay 渲染入口。
- `src/components/ColorPanel/index.tsx`：现有颜色选择面板。
- `src/commands/registry.ts` + `src/shortcuts/store.ts`：统一快捷键系统。
- `src/stores/uiInteraction.ts`：canvas input lock，防止 UI 面板 pointer 穿透到绘画链路。

约束：

- 新快捷键必须注册 command，禁止新增长期 `window keydown` 旁路。
- 新增用户可见 command 需要 `en-US` 与 `zh-CN` i18n key。
- 面板 pointer 事件必须 `stopPropagation`，并在 pointer lifecycle 内 acquire/release canvas input lock。

## 设计方案

1. 新增 command
   - ID：`color.openQuickPicker`。
   - 默认绑定：Windows `Ctrl+Space`，macOS 留空，避免和系统 Spotlight 冲突。
   - `visibility: user`，使 Shortcut Keys 可编辑。
   - `run` 调用 Canvas 暴露的打开函数，不直接操作 React state。

2. 记录当前 cursor 位置
   - 在画布 shell 层维护最近一次 `pointermove/mousemove` 的 `clientX/clientY`。
   - `Ctrl + Space` 使用这个位置作为 anchor。
   - 若应用启动后还没有任何 pointer 位置，唯一 fallback 为 viewport center，并在测试中固定该行为。

3. 新增 `ColorQuickPanel`
   - 渲染在 `CanvasSurface` overlay 内，和 Brush Quick Panel 同级。
   - 外壳复用 Brush Quick Panel 的定位与视觉样式。
   - 内容直接放 `<ColorPanel />`。
   - 默认尺寸按当前 ColorPanel 内容收敛，避免引入 Brush Library 的可调整尺寸复杂度。

4. 抽出面板输入锁
   - 从 `BrushQuickPanel.tsx` 提取一个小 hook，例如 `useCanvasPanelInputLock`。
   - Brush Quick Panel 与 Color Quick Panel 共用，避免再次出现 UI pointer 穿透绘画。
   - 关闭、卸载、`pointerup`、`pointercancel`、`lostpointercapture` 都释放锁。

5. 关闭规则
   - 点击面板外关闭。
   - `Esc` 关闭。
   - `Ctrl + Space` 再次触发时更新 anchor 并保持打开。
   - 选择颜色、切换色板、拖 hue/saturation 不关闭。

## 实施步骤

1. 将 `brushQuickPanelPosition.ts` 的定位函数复用或改名为通用 quick panel 定位函数。
2. 新增 `ColorQuickPanel.tsx` 与样式；只做 ColorPanel wrapper，不复制取色逻辑。
3. 在 `useCanvasUiInteractions.ts` 增加 color quick panel state、open/close/reposition 方法。
4. 在 `CanvasSurface.tsx` 渲染 Color Quick Panel，并接入 outside click / hover / input lock。
5. 在 `commands/registry.ts` 注册 `color.openQuickPicker`，通过 window bridge 调用 Canvas 打开函数。
6. 补齐 `src/locales/en-US.json`、`src/locales/zh-CN.json`。
7. 添加回归测试。

## 测试计划

目标测试：

- `Ctrl + Space` 触发 `color.openQuickPicker`。
- 面板按最近 cursor 位置打开，并复用 Brush Quick Panel clamp 规则。
- 已打开时再次触发会移动到新 cursor 位置，不关闭。
- 面板内拖拽/点击不会进入 canvas 绘画链路，input lock 成对释放。
- 点击外部与 `Esc` 会关闭。
- 选色后面板保持打开。

验证命令：

```bash
pnpm -s test -- src/components/Canvas/__tests__/BrushQuickPanel.test.tsx
pnpm -s test -- src/components/ColorPanel/ColorPanel.test.tsx
pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --paths "src/components/Canvas,src/components/ColorPanel,src/commands,src/shortcuts,src/locales" --json
```

## 非目标

- 不改右侧固定 ColorPanel。
- 不改 Brush Quick Panel 的画笔列表行为。
- 不新增独立颜色模型或新的色彩转换逻辑。
- 不做完整 floating panel 系统重构。

## 已确认

- macOS 默认绑定先留空，避免和系统 Spotlight 冲突。