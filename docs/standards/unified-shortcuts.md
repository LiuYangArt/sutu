# 统一快捷键系统规范（Unified Shortcuts）

> 状态：Active  
> 适用范围：`src/commands/*`、`src/shortcuts/*`、所有显示快捷键的 UI（Toolbar/Panel/Tooltip/Command Palette）  
> 最后更新：2026-02-23

## 1. 目标与边界

本规范用于保证新增功能默认遵守 M6.6 统一快捷键系统，避免再次出现并行分发、菜单提示缺失、快捷键不可配置等回归。

当前系统边界：

1. 快捷键事件统一由 `src/commands/runtime.ts` 处理与消费。
2. 命令定义统一登记在 `src/commands/registry.ts`。
3. 用户配置统一由 `src/shortcuts/store.ts` 与 `shortcuts.json` 管理。
4. 路由模式仅允许 unified（禁止 `legacy/hybrid`）。

## 2. 硬规则（必须遵守）

1. 禁止新增非 unified 分发路径，禁止恢复 `legacy/hybrid` 选项。
2. 任何用户可见快捷键功能，必须先有 command 定义，再做 UI 接入。
3. 快捷键展示文案必须来自 `useShortcutLabel(commandId, fallback)`，禁止硬编码。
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

1. 通过 `const shortcutX = useShortcutLabel('<command.id>', '<fallback>')` 读取展示值。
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

## 6. 回归检查清单（PR 必检）

1. 新命令可在 Shortcut Keys 页面被搜索并编辑。
2. 修改绑定后，菜单/面板/tooltip 显示即时更新。
3. 同一按键不会触发重复命令（无双分发）。
4. 导入旧配置（含已废弃 routingMode）后仍强制 unified，且功能可用。
5. `en-US` 与 `zh-CN` 文案齐全，无硬编码 UI 文案新增。

## 7. 推荐测试

自动化：

1. `pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts`
2. `pnpm -s test -- src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`
3. `pnpm -s test -- src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts`
4. `pnpm -s typecheck`

手动：

1. 在 `Settings > Shortcut Keys` 修改 `settings.toggle` 为新组合键。
2. 打开主菜单，确认 `Settings` 行右侧快捷键文本同步变化。
3. 触发快捷键，确认可正常开关 Settings 且无重复触发。
