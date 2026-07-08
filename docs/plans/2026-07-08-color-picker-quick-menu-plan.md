# Color Picker 快捷菜单计划

> Date: 2026-07-08
> Status: Ready for handoff
> Scope: `Ctrl + Space` 在当前鼠标位置弹出 Color Picker 快捷面板。
> 实施者注意：本文档为自包含实施指南。所有 API 名称、文件路径、行为规则均已对照代码库核实（2026-07-08），实施时严格按本文执行，不要自行发挥。若发现文档与代码不一致，停下来报告，不要猜。

## 需求结论

新增一个画布级 Color Picker 快捷菜单：

- 按 `Ctrl + Space` 打开。
- 若已打开，再按 `Ctrl + Space`：移动到当前鼠标 cursor 位置重新打开，不关闭。
- 位置规则复用 Brush Quick Panel：以 cursor 为锚点居中，贴近窗口边缘时防溢出（clamp）。
- 面板样式复用画笔右键快捷菜单（Brush Quick Panel）外壳。
- 面板内容复用现有 `ColorPanel`，不重写取色逻辑。
- 选中颜色后保持打开。
- 点击面板外关闭；`Esc` 关闭。
- 面板内 pointer 交互必须阻止画笔画到画布上，使用和 Brush Quick Panel 同一套 canvas input lock 规则。

## 已核实的现状（实施者必读）

以下事实已对照代码核实，直接引用，不需要重新调研：

### 复用目标的确切 API

- **定位函数** `src/components/Canvas/brushQuickPanelPosition.ts`：
  ```ts
  export interface BrushQuickPanelPositionInput {
    anchorX: number; anchorY: number;
    panelWidth: number; panelHeight: number;
    viewportWidth: number; viewportHeight: number;
    margin?: number; // default 12
  }
  export function calculateBrushQuickPanelPosition(input): { left: number; top: number }
  ```
  行为：面板中心对齐 anchor，再 clamp 到 `[margin, viewport - size - margin]`。**直接复用，不改名不搬家**（改名会牵连 BrushQuickPanel 与其测试，收益低）。

- **Canvas input lock** `src/stores/uiInteraction.ts`（`useUiInteractionStore`，refcount 计数）：
  - `acquireCanvasInputLock()` / `releaseCanvasInputLock()` / `resetCanvasInputLock()`
  - 调用方式：`useUiInteractionStore.getState().acquireCanvasInputLock()`。
  - BrushQuickPanel 中的现成模式（`src/components/Canvas/BrushQuickPanel.tsx` 约 L254、L434-L465）：用 `activePointerLockIdsRef: Set<number>` 按 pointerId 计数；`handlePanelPointerDown` 中 `event.stopPropagation()` + acquire；`pointerup/pointercancel/lostpointercapture` 时 release；面板关闭和组件卸载时 `releaseAllCanvasInputLocks()` 全部释放。

- **BrushQuickPanel 的 props 形态**（新面板照抄此接口）：
  ```ts
  { isOpen: boolean; anchorX: number; anchorY: number;
    onRequestClose: () => void; onHoveringChange?: (hovering: boolean) => void }
  ```
  外部点击关闭：`isOpen` 时挂 window `pointerdown`（capture），用 `event.composedPath()` 判断是否在面板内；`Esc`：window `keydown` 判 `event.key === 'Escape'`（BrushQuickPanel.tsx 约 L354-L385）。

- **状态与开关** `src/components/Canvas/canvasUi/useCanvasUiInteractions.ts`：现有 `brushQuickPanelOpen` / `brushQuickPanelAnchor: {x,y}` / `brushQuickPanelHovering` 三个 state，`openBrushQuickPanel(x, y)` / `closeBrushQuickPanel` / `setBrushQuickPanelHovering`。新面板加平行的一套 `colorQuickPanel*` state 与方法。

- **渲染位置** `src/components/Canvas/canvasUi/CanvasSurface.tsx` 约 L484-L490 渲染 `<BrushQuickPanel …/>`，新面板紧挨其后同级渲染，props 传法照抄。

- **ColorPanel**：组件文件是 `src/components/ColorPanel/index.tsx`（**不存在** `ColorPanel.tsx` 组件文件），导出 `export function ColorPanel()`——**无 props、完全自包含**（内部直接读 `useToolStore` / `useToastStore` / `useI18n`）。因此在新面板里直接 `<ColorPanel />` 即可，禁止给 ColorPanel 加 props。尺寸由 `ColorPanel.css` 决定，无固定 TSX 宽度。

- **命令注册** `src/commands/registry.ts` 中 `commandDefinitions` 数组，参考现有 `color.reset` / `color.swap`（约 L544-L564）。字段：`id / titleKey / category / contexts / visibility / defaultBindings / run`。i18n titleKey 模式为 `commands.<feature>.<item>`（注意是复数 `commands.`，分类标签才是单数 `command.category.*`）。

- **window bridge 模式**：registry.ts 顶部有 `CommandWindow` 类型（`__` 前缀可选方法）+ `getCommandWindow()`；生产侧在 `src/components/Canvas/useGlobalExports.ts` 里把函数挂到 `window`（两处的 window 类型声明都要加）。现有例子：`__canvasOpenFreeTransform`。本功能需要 anchor（画布层的 cursor 位置），所以走 bridge，不能像 `color.reset` 那样直接调 store。

- **`Ctrl+Space` 当前未被任何 command 绑定**，可用。但见「风险」。

- **cursor 位置**：`src/components/Canvas/canvasRuntime/useCanvasImportIngress.ts` 已有 `lastPointerClientPosRef` + window `pointermove` 监听（L32、L60-L65）的现成模式，但它是 hook 内部私有的，**不导出**。新功能自己在 Canvas shell 层维护一份同样模式的 ref（见步骤 3），不要去改 useCanvasImportIngress。

### 相关约束（来自 AGENTS.md，必须遵守）

- 新快捷键必须走统一命令系统注册，禁止新增长期 `window.addEventListener('keydown')` 旁路。
- 新增用户可见 command 需要同时补 `en-US` 与 `zh-CN` i18n key。
- 单文件不超过 1000 行；BrushQuickPanel.tsx 已较大，提取 hook 时注意别把它改肿。

## 设计方案

1. **新增 command**
   - ID：`color.openQuickPicker`；`titleKey: 'commands.color.openQuickPicker'`；`category: 'color'`（与 `color.reset` 同类）；`contexts: ['global']`；`visibility: 'user'`。
   - `defaultBindings`: `{ windows: ['Ctrl+Space'], mac: [] }`（macOS 留空，避免与 Spotlight 冲突）。
   - `run`：`getCommandWindow().__canvasOpenColorQuickPanel?.()`。

2. **window bridge**
   - `CommandWindow` 类型（registry.ts）与 `useGlobalExports.ts` 的本地 window 类型各加 `__canvasOpenColorQuickPanel?: () => void;`。
   - `useGlobalExports.ts` 中挂载/卸载，实现为：读最近 cursor 位置 → 调 `openColorQuickPanel(x, y)`（无论面板当前开关，都调 open——open 幂等地更新 anchor，实现「已打开则移动」）。

3. **记录当前 cursor 位置**
   - 在 Canvas shell 层（与 `useCanvasUiInteractions` 同层，或作为其内部实现）维护 `lastPointerClientPosRef = useRef<{x,y}|null>(null)`，window `pointermove`（`{passive:true, capture:false}`）更新 `clientX/clientY`，卸载时移除监听。参考 `useCanvasImportIngress.ts` L60-L65 的写法。
   - ref 为 `null`（应用启动后还没有任何 pointer 移动）时，fallback 为 viewport 中心 `(window.innerWidth/2, window.innerHeight/2)`，并在测试中固定该行为。

4. **新增 `ColorQuickPanel`**
   - 新文件 `src/components/Canvas/ColorQuickPanel.tsx`（+ 需要时的 css），props 与 BrushQuickPanel 相同：`isOpen / anchorX / anchorY / onRequestClose / onHoveringChange?`。
   - 外壳复用 BrushQuickPanel 的做法：测 DOM 尺寸 → `calculateBrushQuickPanelPosition` → `position: fixed; left/top`；视觉样式对齐（可复用其 css class 或复制其容器样式，以现有 BrushQuickPanel 实现为准）。
   - 内容直接 `<ColorPanel />`。不做可调整尺寸（不引入 Brush Library 的 resize 复杂度）。
   - 不需要 BrushQuickPanel 的拖动（drag-to-move）功能；只要定位 + input lock + 关闭规则。

5. **抽出面板输入锁 hook**
   - 新文件 `src/components/Canvas/useCanvasPanelInputLock.ts`：把 BrushQuickPanel 中 `activePointerLockIdsRef` + acquire/release/releaseAll 的模式提取为 hook，返回 `{ onPanelPointerDown, onPanelPointerUp, onPanelPointerCancel, releaseAll }`（具体拆分以不破坏 BrushQuickPanel 现有行为为准）。
   - BrushQuickPanel 与 ColorQuickPanel 共用。改造 BrushQuickPanel 后必须跑其现有测试 `src/components/Canvas/__tests__/BrushQuickPanel.test.tsx` 保证零回归。
   - 锁的释放时机：`pointerup`、`pointercancel`、`lostpointercapture`、面板关闭、组件卸载——全部成对释放。

6. **状态接线**
   - `useCanvasUiInteractions.ts`：加 `colorQuickPanelOpen` / `colorQuickPanelAnchor` / `colorQuickPanelHovering` state 与 `openColorQuickPanel(x,y)` / `closeColorQuickPanel` / `setColorQuickPanelHovering`，实现照抄 brush 版本。`openColorQuickPanel` 在已打开时仅更新 anchor（保持 open=true）。
   - `CanvasSurface.tsx`：与 BrushQuickPanel 同级渲染 `<ColorQuickPanel …/>`，hovering 同样接入 cursor 抑制逻辑（参考 `brushQuickPanelHovering` 在 CanvasSurface 中的用法，约 L287、L364）。
   - 画布上左键按下时（`handleCanvasPointerDown`）若 color 面板开着则关闭——参考 brush 面板在 L278-L280 的处理。

7. **关闭规则汇总**
   - 点击面板外关闭（window pointerdown capture + composedPath 判定）。
   - `Esc` 关闭（面板自身的 window keydown 监听，仅 `isOpen` 时挂载——这属于面板生命周期内的局部监听，与「禁止长期 keydown 旁路」不冲突，BrushQuickPanel 已是同样做法）。
   - `Ctrl + Space` 再次触发：更新 anchor 并保持打开。
   - 选择颜色、切换色板、拖 hue/saturation 均不关闭（ColorPanel 内交互被面板容器的 stopPropagation + input lock 包住即可，无需改 ColorPanel）。

8. **i18n**
   - `src/locales/en-US.json` 与 `zh-CN.json` 的 `commands.*` 块中加 `commands.color.openQuickPicker`（en：`Open Color Quick Picker`；zh：`打开颜色快捷面板`，措辞可微调但两语必须同步）。

## 实施步骤（按序执行）

1. 提取 `useCanvasPanelInputLock` hook，改造 `BrushQuickPanel.tsx` 使用之；跑 `BrushQuickPanel.test.tsx` 确认零回归。
2. 新增 `ColorQuickPanel.tsx`（定位 + 外壳 + `<ColorPanel />` + 输入锁 + Esc/外点关闭）。
3. `useCanvasUiInteractions.ts` 加 colorQuickPanel state / open / close / hovering 方法，以及 lastPointer ref（或放在合适的 shell 层）。
4. `CanvasSurface.tsx` 渲染 ColorQuickPanel 并接线 hovering / 左键关闭。
5. `useGlobalExports.ts` 挂 `__canvasOpenColorQuickPanel`（读 lastPointer → openColorQuickPanel）。
6. `registry.ts` 注册 `color.openQuickPicker`（含 `CommandWindow` 类型扩展）。
7. 补 `en-US.json` / `zh-CN.json` key。
8. 添加回归测试（见下）。

## 测试计划

测试框架：Vitest + @testing-library/react；参考 `BrushQuickPanel.test.tsx` 的模式（`beforeEach` 中 `useToolStore.setState` 播种 + `useUiInteractionStore.getState().resetCanvasInputLock()`）；如 ColorPanel 子组件过重可参考 `ColorPanel.test.tsx` 用 `vi.mock` 掉 `SaturationSquare` / `VerticalHueSlider`。

新增测试覆盖：

- `Ctrl+Space` 经统一快捷键运行时触发 `color.openQuickPicker`（可用 `executeCommandById` 或模拟 keydown 走 `dispatchShortcutKeyboardEvent`）。
- 面板按最近 cursor 位置打开，clamp 行为与 `calculateBrushQuickPanelPosition` 一致；无 pointer 历史时 fallback 到 viewport 中心。
- 已打开时再次触发：anchor 更新、面板保持打开。
- 面板内 pointerdown → stopPropagation + acquire lock；pointerup/cancel → release；关闭/卸载后 `canvasInputLockCount === 0`。
- 点击外部与 `Esc` 关闭。
- 选色后（`fireEvent` 点击 swatch）面板保持打开。
- BrushQuickPanel 现有测试全绿（hook 提取零回归）。

验证命令：

```bash
pnpm -s test -- src/components/Canvas/__tests__/BrushQuickPanel.test.tsx
pnpm -s test -- src/components/ColorPanel/ColorPanel.test.tsx
pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --paths "src/components/Canvas,src/components/ColorPanel,src/commands,src/shortcuts,src/locales" --json
```

（以上测试文件与脚本均已确认存在。新增的 ColorQuickPanel 测试文件也要加入执行。）

## 风险与注意事项

1. **`Ctrl+Space` 与 Windows 中文输入法冲突（高风险，需真机确认）**：`Ctrl+Space` 是 Windows 下多种中文 IME 的经典中英切换键。命令注册层面它未被占用，但 IME 可能在应用之前吃掉该按键。实施后必须在开启中文输入法的 Windows 真机上手动验证；若被 IME 拦截，向用户报告并等用户定替代键，不要自行换绑定。
2. **Space 平移冲突**：`Space` 单键被画布平移逻辑监听（`useKeyboardShortcuts.ts` / `useSelectionHandler.ts` 中 `e.code === 'Space'`，非命令系统）。需确认按 `Ctrl+Space` 不会误触发平移状态（这些监听点是否检查了 `ctrlKey`）；若会误触发，在平移监听处加 `!e.ctrlKey` 守卫，并在测试中覆盖。
3. **ColorPanel 双实例**：右侧固定 ColorPanel 与快捷面板会同时挂载两个 `<ColorPanel />` 实例。它是自包含读 store 的，状态天然同步，但要留意是否有依赖单实例的副作用（如 toast、全局监听）——测试中同时渲染两个实例验证选色互通。
4. **样式复用范围**：BrushQuickPanel 的外壳样式若与其拖动/resize 逻辑耦合，只取容器视觉部分，不引入拖动行为。

## 非目标

- 不改右侧固定 ColorPanel（不加 props、不改逻辑）。
- 不改 Brush Quick Panel 的画笔列表行为。
- 不新增独立颜色模型或新的色彩转换逻辑。
- 不做完整 floating panel 系统重构。
- 不给 ColorQuickPanel 做拖动或 resize。

## 已确认

- macOS 默认绑定留空，避免和系统 Spotlight 冲突。
- 复用 `calculateBrushQuickPanelPosition` 原名原位，不做通用化改名。
