# 统一快捷键系统规范（Unified Shortcuts）

> 状态：Active  
> 适用范围：`src/commands/*`、`src/shortcuts/*`、所有显示快捷键的 UI（Toolbar/Panel/Tooltip/Command Palette）  
> 最后更新：2026-07-17

## 1. 目标与边界

本规范用于保证新增功能默认遵守 M6.6 统一快捷键系统，避免再次出现并行分发、菜单提示缺失、快捷键不可配置等回归。

当前系统边界：

1. 快捷键事件统一由 `src/commands/runtime.ts` 处理与消费。
2. 命令定义统一登记在 `src/commands/registry.ts`。
3. 用户配置统一由 `src/shortcuts/store.ts` 与 `shortcuts.json`（schema V2，含结构化 binding 与手势设置；V1 仅在内存中迁移，启动不回写）管理。
4. 路由模式仅允许 unified（禁止 `legacy/hybrid`）。

## 2. 硬规则（必须遵守）

1. 禁止新增非 unified 分发路径，禁止恢复 `legacy/hybrid` 选项。
2. 任何用户可见快捷键功能，必须先有 command 定义，再做 UI 接入。
3. 快捷键展示文案必须来自 `useShortcutLabel(commandId)`，禁止硬编码或传兜底字符串（由 `CommandId` 联合类型与单参签名在编译期强制约束）。
4. 需要出现在 Shortcut Keys 设置页的命令，`visibility` 必须为 `user`。
5. 新增命令必须提供 `defaultBindings.windows` 与 `defaultBindings.mac`。
6. UI 可见文案必须有 i18n key；不得把快捷键字符串写死在翻译文本中。

## 3. 新增命令标准流程

### 3.1 注册命令

在 `src/commands/registry.ts` 增加 `CommandDefinition`，至少包含：

1. `id`：全局唯一，建议 `domain.action` 形式（例如 `settings.toggle`）。
2. `titleKey`：i18n key。
3. `category`：用于设置页分组。
4. `contexts`：命令可执行上下文。
5. `defaultBindings`：Windows/macOS 默认绑定。
6. `run`：执行逻辑。

### 3.2 默认绑定接入

`src/commands/bindings/defaultBindings.ts` 会自动从 registry 生成映射；新增命令无需另建分支逻辑，但必须保证默认绑定可被规范化（`normalizeBinding`）。

### 3.3 设置页可编辑性

若命令需允许用户自定义快捷键：

1. `visibility` 设为 `user`。
2. 确保命令在 `Shortcut Keys` 页可搜索到（按 `title/id/category`）。
3. 若有冲突策略特殊要求，需补充对应测试。

## 4. UI 显示规范（菜单/面板/tooltip）

### 4.1 菜单与上下文菜单

1. 通过 `const shortcutX = useShortcutLabel('<command.id>')` 读取展示值（store 按当前平台同步派生默认标签，禁止传入硬编码兜底字符串）。
2. 菜单行右侧使用统一样式类 `.shortcut` 或既有菜单快捷键样式类。
3. 未绑定时显示空字符串，不显示硬编码兜底提示词（如 `Unbound`）到菜单右侧。

### 4.2 Tooltip / title

1. 需要包含快捷键的 tooltip，使用 i18n 模板拼接，例如：
   - `toolbar.quickExportShortcutTitle` + `{ shortcut }`
2. tooltip 内容来源必须是 `useShortcutLabel` 的当前值，确保用户改键后即时同步。

### 4.3 禁止事项

1. 禁止在 JSX 中写死 `Ctrl+X` / `Meta+X` 等字符串作为展示值。
2. 禁止从 command registry 直接读取 `defaultBindings` 用于 UI 展示（会绕过用户自定义）。
3. 禁止新增独立快捷键映射表与统一 store 并存。

## 5. 旁路 keydown 约束

允许存在少量历史旁路监听仅用于 unified 初始化前兜底，但新增功能不得继续扩散该模式。

要求：

1. 旁路监听必须先检查 `isShortcutEventConsumed(event)`。
2. unified 初始化后必须让位（例如 `shortcutState.initialized` 后直接 return）。
3. 新增 PR 若引入旁路监听，必须在 PR 描述写明原因、生命周期、回收计划。

## 6. Pointer shortcut 规范（Click / Click Drag，2026-07 重写）

### 6.1 能力边界

快捷键系统处理三类触发：

1. 一次性 keyboard command：keydown 触发一次 `run`。
2. Pointer `Click`：pointerdown 解析候选，pointerup 时位移未超阈值才执行一次 `run`。
3. Pointer `Click Drag`：pointerdown 解析候选，位移首次超过阈值时启动；有注册 drag adapter 的命令由 session 驱动 `begin/move/end/cancel` 生命周期（如 `brush.adjustParameters`、`view.skysphereOrbit`、`artboard.panViewport`、`artboard.zoomViewport`），无 adapter 的普通 command 在越阈值时执行一次 `run`。

binding 显式携带 gesture 类型（shortcuts.json V2）：

```ts
type ShortcutBinding =
  | { kind: 'keyboard'; chord: string }
  | { kind: 'pointer'; chord: string; gesture: 'click' | 'clickDrag' };
```

- gesture 是 binding 的属性，不是 command 的属性；同一 command 可同时拥有 keyboard、Click、Click Drag bindings。
- 查表与冲突身份键为稳定 lookup key（`keyboard:<chord>` / `pointer:<gesture>:<chord>`），展示文本不作为身份。
- 同一 chord 的 Click 与 Click Drag 互不冲突；相同 chord + 相同 gesture + 重叠 command context 才冲突。

阈值（`Click Drag Threshold`）：

- 存放于 `shortcuts.json` 的 `settings.clickDragThresholdPx`，默认 `30`，范围 `0..100`，随快捷键配置导入导出与 Reset All。
- 使用屏幕 CSS px（不随画布缩放变化），按 pointerdown 点到当前点的 `Math.hypot(dx, dy)` 计算；`distance <= threshold` 保持 Click 候选，首次 `distance > threshold` 进入 Click Drag 且 Click 永久作废。
- 阈值只影响快捷键系统拥有的 Click / Click Drag 手势；图层拖动、滑块、面板移动、套索、Artboard item move、held Space/右键平移等不可改绑的局部拖拽不得读取该阈值。

以下输入仍不属于 command binding 模型，禁止机械迁移：

- Space/Shift/Ctrl/Alt 的按下—保持—松开 held-key 状态（临时平移、线条约束、临时吸管）；
- 控件/会话局部键盘语义：输入框 Enter 提交 / Escape 回滚、Command Palette 方向键/Enter/Escape、dialog/menu/quick panel 的 Escape 关闭；
- 作用域内 session command（Curves session 的本地 Undo/Redo、Curve point Delete、Free Transform 与 Stroke Spline 的 Enter/Escape），待 session command/context 模型成熟后再评估迁移。

### 6.2 Pointer 硬规则

1. Pointer shortcut 必须经 `resolvePointerShortcutGestures(pointerdown)` 一次性同时解析 Click 与 Click Drag 候选；禁止组件直接根据修饰键状态决定可编辑手势的归属，禁止在 pointermove/pointerup 重新 resolve。
2. `resolvePointerShortcutGestures` 为 resolve-only 契约：不调用 `run`、不做 `preventDefault`/`stopPropagation`、不写 consumed 标记；DOM 副作用、capture 与 gesture session 归调用方。每个 pointerdown 最多解析一次，未命中（返回 null）时调用方不得 `preventDefault`，输入必须原样落入下层 handler。
3. Click / Click Drag 消歧只能由 `src/shortcuts/pointerGestureSession.ts` 的 `PointerShortcutGestureSession` 执行；禁止新增第二套阈值判断或 pointer 分流。阈值一律读取 `useShortcutStore.getState().clickDragThresholdPx`，禁止硬编码。
4. 一次性 command 的执行统一走 `executeResolvedPointerShortcut(resolution, event)`（Click 在 pointerup、一次性 Click Drag 在越阈值时）；resolution 在 pointerdown 已通过 context/when gate，执行时不得重复 gate。
5. 连续拖拽 command 通过 `registerPointerClickDragAdapter(commandId, adapter)` 注册 adapter（`begin/move/end/cancel`），由挂载的 surface（Canvas/Artboard）在 effect 中注册并执行返回的 cleanup；adapter `begin` 返回 false 表示 surface 当前无法接管，本次 gesture 结束且不得回退成 Click；adapter 抛错先释放 ownership，补 commandId/phase 上下文后 rethrow，不得吞异常。
6. 触发后的位移算法归各 adapter 所有（画笔为完整 down delta、天空球为逐 move 增量、Artboard 复用原 session）；session 只判阈值，不做死区扣除或"手感优化"。
7. registry 全部 default binding 必须可通过 `normalizeDefaultBinding` 规范化，由 `src/commands/registry.test.ts` 的审计测试守护；pointer 默认值必须显式写出 `{ pointer, gesture }` 对象形式。
8. 用户可见（`visibility: 'user'`）的 Pointer binding 必须可在 Shortcut Keys 设置页录制（录制同时监听 `keydown` 与 primary `pointerdown` 的 button 0/2），且 gesture 类型由页面上的 Click / Click Drag selector 显式选择，不得按 commandId 隐式推断。
9. unified 初始化前的 fallback 逻辑必须与 registry canonical 语义保持 parity，并有测试锁定（如 merge 命令的 initialized 前后归属）。
10. 继续旁路的局部 session command 必须有明确作用域、生命周期和测试。
11. 主 Enter 与 Numpad Enter 是同一逻辑键 `Enter`；不得引入区分 `NumpadEnter` 的 binding token。

### 6.3 Ownership 契约

- interactive surface 只在 `resolvePointerShortcutGestures` 命中至少一个候选时 `preventDefault`、停止下层输入并建立 pointer capture；未命中时完全放行（画布落笔、Artboard item move 等原路径照常运行）。
- 一旦命中，shortcut session 从 pointerdown 起独占该 pointer：底层绘画/选择/移动不并行，也不在 pointerup 后重放；pointercancel、意外 lostpointercapture、window blur 取消 gesture 且不执行 Click；pointerleave 不结束 session；第二个 pointer 不接管。
- 这是用户把鼠标 chord 显式绑定给快捷键后的可预期代价，设置页必须展示该说明文案（`shortcutKeys.pointerOwnershipNote`）。
- `canvas2d` 与 `skysphere` 是互斥的 canvas surface context（与 `tool` 并存激活），使 `brush.adjustParameters` 与 `view.skysphereOrbit` 可合法共享 `MouseRight · Click Drag`；冲突检测只按 definition context 交集判断，不得根据 `when` 函数做静态互斥猜测。

## 7. 回归检查清单（PR 必检）

1. 新命令可在 Shortcut Keys 页面被搜索并编辑。
2. 修改绑定后，菜单/面板/tooltip 显示即时更新。
3. 同一按键不会触发重复命令（无双分发）。
4. 导入旧配置（含已废弃 routingMode）后仍强制 unified，且功能可用。
5. `en-US` 与 `zh-CN` 文案齐全，无硬编码 UI 文案新增。

## 8. 推荐测试

自动化：

1. `pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts`
2. `pnpm -s test -- src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`
3. `pnpm -s test -- src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts`
4. `pnpm -s test -- src/shortcuts src/commands/runtime.test.ts`
5. `pnpm -s test -- src/components/Canvas/__tests__/canvasPointerShortcutWiring.test.tsx src/components/Artboard/ArtboardWorkspace.test.tsx`
6. `pnpm -s typecheck`

手动：

1. 在 `Settings > Shortcut Keys` 修改 `settings.toggle` 为新组合键。
2. 打开主菜单，确认 `Settings` 行右侧快捷键文本同步变化。
3. 触发快捷键，确认可正常开关 Settings 且无重复触发。
