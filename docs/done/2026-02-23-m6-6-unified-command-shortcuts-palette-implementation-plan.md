# M6.6 统一命令体系 + 快捷键系统 + F3 命令搜索菜单落地计划（优化版）

**日期**: 2026-02-23  
**状态**: Draft（待评审）  
**关联 Issue**: #112  
**Issue 链接**: https://github.com/LiuYangArt/sutu/issues/112  
**关联文档**:
- `docs/todo/development-roadmap.md`（6.6 快捷键系统）
- `docs/postmortem/2026-02-02-input-shortcut-conflict.md`（输入框冲突经验）
- `docs/postmortem/2026-02-11-curves-panel-session-and-gpu-fallback.md`（repeat/重复触发经验）

---

## 0. 直接结论

采用“**统一命令注册中心（Single Source of Truth）+ 渐进式路由迁移**”方案，分阶段完成“命令定义、快捷键触发、菜单/Tooltip显示、Command Palette执行”收口，并显式控制迁移风险。

落地顺序：

1. 建立命令契约与注册中心，先只做“旁路读 + 不改行为”。
2. 建立统一 Shortcut Runtime，并引入 `routingMode: legacy | hybrid | unified` 迁移门禁，解决双监听重复触发风险。
3. 接入 `Settings > Shortcut Keys` 与 `shortcuts.json` 持久化（独立于 `settings.json`，但使用同一 `AppConfig` 目录）。
4. 上线画布内 Command Palette（默认 `F3`，mac 增加 `Cmd+Shift+P` 兜底）。
5. 按清单替换所有硬编码快捷键显示与监听，完成“显示=真实绑定”。

---

## 1. 目标与范围

## 1.1 本期目标

1. 所有用户可执行命令统一收口为“可注册、可查询、可执行”的命令体系。
2. 快捷键系统不再分散在组件中硬编码，支持用户自定义和冲突检测。
3. 设置页新增 `Shortcut Keys` 标签页，支持搜索、编辑、冲突提示、重置、导入导出。
4. 画布内按 `F3` 打开命令搜索菜单，支持命令检索与执行。
5. 菜单、Toolbar、Tooltip、面板提示全部动态展示当前真实绑定。
6. 快捷键配置独立存储为 `shortcuts.json`，并具备损坏恢复能力。

## 1.2 本期不做

1. 不做多键序列（如 `Ctrl+K Ctrl+S`）。
2. 不做鼠标手势绑定。
3. 不做宏命令录制。
4. 不做跨设备云同步。
5. 不做插件化命令总线。

## 1.3 约束与口径

1. 配置路径口径以 `@tauri-apps/plugin-fs` 的 `BaseDirectory.AppConfig` 为准，不在代码中硬编码平台绝对路径。
2. 当前应用标识为 `com.sutu`，文档示例路径需与此一致。
3. 迁移期允许 `hybrid`，但必须保证同一键盘事件最多执行一次命令。
4. 输入控件中不得误触工具类快捷键（继承历史修复语义）。

---

## 2. 现状与问题（基于当前代码）

## 2.1 分散现状

1. `src/App.tsx`：文件/面板/颜色类快捷键硬编码监听。
2. `src/components/Canvas/useKeyboardShortcuts.ts`：工具、选择、图层操作快捷键硬编码。
3. `src/components/LayerPanel/index.tsx`：`F2` 等局部快捷键单独监听。
4. `src/components/SidePanel/LeftToolbar.tsx`：工具 Tooltip 快捷键文本硬编码。
5. `src/components/Toolbar/index.tsx`：菜单项快捷键文案硬编码。
6. `src/components/CurvesPanel/index.tsx`：Undo/Redo 标题文案内嵌快捷键。
7. `src/components/DebugPanel/index.tsx`：面板提示文案内嵌快捷键。
8. `src/locales/en-US.json` / `src/locales/zh-CN.json`：部分快捷键文本写死在翻译文案中。

## 2.2 已知风险

1. 输入框冲突曾出现，说明上下文与焦点判断仍分散在各组件。
2. 同一命令在多个位置展示不同快捷键，存在“显示与行为不一致”风险。
3. 迁移期双监听并存容易出现重复触发。
4. 现有大文件（如 `SettingsPanel`、`settings store`）继续堆逻辑会加剧维护风险。

---

## 3. 方案选型（Brainstorming）

## 3.1 方案 A：继续在现有监听上打补丁

效果：
1. 开发快，短期可见。  
2. 改动面小。

问题：
1. 无法消除命令定义分散根因。  
2. 菜单/Tooltip/设置页仍各自维护。  
3. F3 覆盖范围与一致性难保障。

结论：不推荐。

## 3.2 方案 B：统一命令注册中心 + 快捷键运行时 + 命令搜索（推荐）

效果：
1. 命令、绑定、显示、执行共用同一模型，天然一致。  
2. 冲突检测、上下文优先级、导入导出统一实现。  
3. F3/Cmd+Shift+P 直接复用注册表，覆盖完整命令集。  
4. 可通过 `legacy/hybrid/unified` 门禁平滑迁移。

代价：
1. 需要一次命令盘点和映射迁移。  
2. 需要补齐契约级测试与回归测试。

结论：推荐。

## 3.3 方案 C：重型插件化命令总线

效果：
1. 扩展能力最强。

问题：
1. 超出 M6.6 范围，投入产出比低。  
2. 周期长，风险高。

结论：当前不采用。

---

## 4. 推荐架构（方案 B）

## 4.1 核心分层

1. **Command Registry（命令注册中心）**  
定义 `id / titleKey / category / contexts / binding / run / when / visibility`。

2. **Shortcut Runtime（快捷键运行时）**  
统一监听 `keydown`，执行解析、上下文匹配、命令调度、消费标记。

3. **Shortcut Persistence（配置持久化）**  
读写 `shortcuts.json`（`BaseDirectory.AppConfig`），支持校验、迁移、损坏恢复。

4. **Shortcut Settings UI（设置页）**  
按命令分组展示，支持搜索、录入、冲突提示、重置、导入导出。

5. **Command Palette（命令搜索）**  
画布内弹出，仅搜索命令并执行，不承载复杂工作流。

## 4.2 迁移门禁与路由模式

定义 `ShortcutRoutingMode = 'legacy' | 'hybrid' | 'unified'`：

1. `legacy`：仅旧路径执行（兜底/紧急回滚）。
2. `hybrid`：新运行时先执行；命中并消费后，旧监听必须跳过。
3. `unified`：仅新运行时执行，旧监听移除。

执行不变量：

1. 同一 `KeyboardEvent` 最多执行一个命令。
2. `hybrid` 阶段必须有可观测日志（dev only）统计“命中率/回退次数/重复拦截次数”。
3. 回滚只切模式，不回滚数据文件结构。

## 4.3 上下文模型

优先级（高到低）：

1. `modal`
2. `palette`
3. `panel`
4. `tool`
5. `global`

冲突规则：

1. 同一上下文内禁止重复绑定。
2. 跨上下文允许重复，按优先级命中。
3. `input/textarea/contenteditable/select` 默认屏蔽非白名单命令。

## 4.4 命令数据契约（建议）

```ts
type CommandContext = 'global' | 'tool' | 'panel' | 'modal' | 'palette';
type RepeatPolicy = 'allow' | 'blockOnRepeat';
type EditablePolicy = 'blockInEditable' | 'allowInEditable' | 'onlyInEditable';
type CompositionPolicy = 'allow' | 'blockWhenComposing';
type Visibility = 'user' | 'dev';

interface CommandDefinition {
  id: string; // e.g. file.save
  titleKey: string; // i18n key
  category: 'file' | 'edit' | 'view' | 'tool' | 'layer' | 'panel' | 'settings' | 'debug';
  contexts: CommandContext[];
  visibility: Visibility; // user/dev
  defaultBindings: {
    windows: string[];
    mac: string[];
  };
  repeatPolicy?: RepeatPolicy; // default: blockOnRepeat
  editablePolicy?: EditablePolicy; // default: blockInEditable
  compositionPolicy?: CompositionPolicy; // default: blockWhenComposing
  when?: (state: CommandRuntimeState) => boolean;
  run: (ctx: CommandExecutionContext) => void | Promise<void>;
}
```

## 4.5 配置文件契约（建议）

```ts
interface ShortcutsFileV1 {
  version: 1;
  updatedAt: string;
  bindings: Record<string, string[]>; // commandId -> bindings
}
```

异常策略：

1. JSON 解析失败或 schema 不合法：回退默认绑定并记录错误日志。
2. commandId 无法识别：丢弃该条并记录 warn。
3. 空绑定允许（表示用户主动清空快捷键），但 UI 需明确提示。

## 4.6 显示位点收口清单（必须覆盖）

1. `src/components/Toolbar/index.tsx`
2. `src/components/SidePanel/LeftToolbar.tsx`
3. `src/components/LayerPanel/index.tsx`
4. `src/components/CurvesPanel/index.tsx`
5. `src/components/DebugPanel/index.tsx`
6. `src/locales/en-US.json`
7. `src/locales/zh-CN.json`

---

## 5. 分阶段 Implementation Plan

## P0：命令盘点、边界冻结、拆分前置

1. 盘点现有快捷键命令来源（App/Canvas/LayerPanel/Toolbar/Tooltip/Panel）。
2. 冻结命令 ID 规范：`domain.action`。
3. 明确 `visibility=user|dev`，定义“是否进入快捷键设置页”的边界。
4. 冻结快捷键字符串规范和平台映射。
5. 先完成大文件拆分前置：为 `ShortcutKeysSettings` 建立独立组件文件。

交付物：

1. 命令清单附录（本计划文档中维护）。
2. `src/commands/types.ts`
3. `src/components/SettingsPanel/ShortcutKeysSettings.tsx`（空骨架）

## P1：Command Registry + Runtime 骨架 + 路由门禁

1. 新建命令注册中心并录入现有命令（不改行为）。
2. 新建 Runtime 与命中解析。
3. 引入 `ShortcutRoutingMode` 与消费标记。
4. `hybrid` 模式下新运行时优先，旧监听仅在未消费时执行。
5. 增加 dev 日志：命中命令、上下文、是否回退旧路由。

交付物：

1. `src/commands/registry.ts`
2. `src/commands/runtime.ts`
3. `src/commands/routingMode.ts`
4. `src/commands/bindings/defaultBindings.ts`

## P2：Shortcut 持久化、校验与冲突检测

1. 新增 `shortcuts.json` 读写模块（`BaseDirectory.AppConfig`）。
2. 加入 schema 校验、版本迁移、损坏回退。
3. 实现同上下文冲突拦截与跨上下文优先级规则。
4. 实现“重置全部/重置单条/导入/导出”。

交付物：

1. `src/shortcuts/store.ts`
2. `src/shortcuts/persistence.ts`
3. `src/shortcuts/conflict.ts`
4. `src/shortcuts/schema.ts`

## P3：Settings > Shortcut Keys UI

1. 在 `SettingsPanel` 接入 `shortcutKeys` 标签。
2. 分组展示命令，支持搜索和过滤（含 dev 命令隐藏策略）。
3. 实现录入组件（捕获按键、规范化、冲突提示、保存）。
4. 提供导入、导出、重置。
5. 新增 i18n key（`en-US` 与 `zh-CN` 同步）。

交付物：

1. `src/components/SettingsPanel/ShortcutKeysSettings.tsx`
2. `src/components/SettingsPanel/ShortcutKeysSettings.css`
3. `src/locales/en-US.json` / `src/locales/zh-CN.json` 新键

## P4：Command Palette（Canvas 内）

1. 注入 `CommandPalette`，默认绑定 `F3`。
2. mac 增加 `Cmd+Shift+P` 作为默认兜底绑定。
3. 打开时接管焦点，关闭后恢复画布交互。
4. 回车执行，`Esc` 关闭。
5. 命令项实时显示当前绑定。

交付物：

1. `src/components/CommandPalette/index.tsx`
2. `src/components/CommandPalette/CommandPalette.css`

## P5：替换硬编码监听与显示（分批）

1. Batch A：`Toolbar`、`LeftToolbar`、`LayerPanel` 显示文本改动态。
2. Batch B：`CurvesPanel`、`DebugPanel` 中快捷键提示改动态。
3. Batch C：`App.tsx`、`useKeyboardShortcuts.ts` 监听迁移到统一分发。
4. 仅保留组件内部私有编辑行为在本地处理（不纳入统一命令）。

## P6：测试、灰度、切换 unified

1. 补齐 parser/conflict/runtime/settings/palette 回归测试。
2. 将 `tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts` 从 `todo` 改为可执行测试。
3. 灰度期间监控“回退次数/重复拦截次数/命中覆盖率”。
4. 指标达标后切换 `routingMode=unified`，保留 `legacy` 应急开关。

---

## 6. Task List（可直接执行）

1. [ ] 新增命令 ID 规范与命令清单附录（含 `visibility` 字段）。
2. [ ] 新建 `src/commands/*`（类型、注册中心、运行时、routingMode）。
3. [ ] 为运行时加入“单事件单命令”消费保障。
4. [ ] 新建 `src/shortcuts/*`（schema、解析、归一化、冲突、持久化）。
5. [ ] `shortcuts.json` 接入 `BaseDirectory.AppConfig` 读写与异常回退。
6. [ ] 在 `SettingsPanel` 增加 `Shortcut Keys` 标签并拆分独立组件文件。
7. [ ] 实现快捷键录入、冲突提示、重置、导入、导出。
8. [ ] 实现 `CommandPalette`（F3 + Cmd+Shift+P、搜索、执行、关闭）。
9. [ ] 完成显示位点收口：Toolbar/LeftToolbar/LayerPanel/CurvesPanel/DebugPanel/locales。
10. [ ] 迁移 `App.tsx`、`useKeyboardShortcuts.ts` 到统一分发。
11. [ ] 新增/更新 i18n key（`en-US`、`zh-CN` 双语同步）。
12. [ ] 补齐单测与集成测试，并落地 M6.6 feature 用例（不再 `it.todo`）。

---

## 7. 验收标准

1. 所有 `visibility=user` 命令都能在快捷键设置页中检索到。
2. 同上下文冲突编辑时实时提示，且禁止保存非法冲突。
3. 菜单、Toolbar、Tooltip、面板提示显示与实际触发绑定一致。
4. 画布内 `F3` 可打开命令搜索；mac 下 `Cmd+Shift+P` 同样可打开。
5. `shortcuts.json` 独立存储于 `AppConfig`，损坏时自动回退默认并有诊断日志。
6. 输入框/textarea/contenteditable/select 中输入文字不会误触工具命令。
7. `hybrid` 阶段不存在同一按键触发两次命令。
8. 切换 `routingMode=unified` 后，核心快捷键行为与 `legacy` 语义一致。
9. `tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts` 具备可执行断言，不再是模板占位。

---

## 8. 验证方案

## 8.1 自动化测试

1. `shortcuts parser`：规范化、平台映射、非法键处理、schema 校验。
2. `conflict detection`：同上下文冲突拦截、跨上下文优先级命中。
3. `runtime dispatch`：同一事件仅执行一个最高优先级命令；`repeat` 策略生效。
4. `editable/composition gate`：输入控件与 `isComposing` 场景不误触。
5. `settings UI`：录入、冲突提示、重置、导入导出。
6. `command palette`：F3/Cmd+Shift+P 打开、搜索过滤、Enter 执行、Esc 关闭。
7. `display binding`：显示文本随绑定变化实时更新。
8. `hybrid migration`：新旧并存时不重复触发；`legacy` 回滚可用。

## 8.2 手测步骤（产品/开发共用）

1. 打开 `Settings > Shortcut Keys`，将“保存”改为 `Ctrl+Alt+S` 并应用。  
预期：菜单“保存”显示同步为 `Ctrl+Alt+S`，旧 `Ctrl+S` 不再触发保存。

2. 将同上下文另一个命令也设为 `Ctrl+Alt+S`。  
预期：出现冲突提示，无法保存。

3. 在画布按 `F3`，输入“导出”并回车。  
预期：执行“快速导出”并关闭搜索栏。

4. macOS 下按 `Cmd+Shift+P`。  
预期：与 `F3` 一致打开命令搜索栏。

5. 在任意输入框输入 `b/e/m`，并尝试 `Ctrl/Cmd+T`。  
预期：输入正常，且不误触工具切换或变换命令。

6. 手动写入非法 `shortcuts.json` 后重启。  
预期：应用启动正常，回退默认绑定，日志可见错误信息。

7. 灰度期切换 `routingMode=legacy/hybrid/unified` 各执行一次。  
预期：`hybrid` 无重复触发，`legacy` 可兜底，`unified` 行为稳定。

---

## 9. 风险与回滚

1. **风险：迁移期双监听导致重复触发**  
缓解：`routingMode` + 事件消费标记 + 自动化回归测试。

2. **风险：上下文判断遗漏导致误触**  
缓解：统一 `editable/composition` 策略，固化输入框回归用例。

3. **风险：命令覆盖不全导致“看得见但改不了”**  
缓解：P0 先完成命令盘点，未注册命令不得宣称“统一完成”。

4. **风险：大文件继续膨胀**  
缓解：P0/P3 先拆分 `ShortcutKeysSettings`，避免继续在 `SettingsPanel/index.tsx` 堆叠。

5. **回滚策略**  
保留 `routingMode=legacy` 应急开关，故障时一键切回旧分发路径；保留 `shortcuts.json`，不做破坏性回滚。

---

## 10. 置信度与 Thought（中文）

**当前置信度：0.87（高）**

关键判断：

1. 采用统一命令模型是解决“行为/显示不一致”与“维护成本上升”的唯一低复杂度长期方案。
2. 本次优化的核心不是“再加一个快捷键页”，而是“建立可迁移、可回滚、可验证”的命令基础设施。
3. 迁移门禁（`legacy/hybrid/unified`）与可观测指标是上线稳定性的必要条件。

主要疑虑：

1. `visibility=dev` 命令是否允许用户自定义，需要产品最终口径。
2. Command Palette 最终是否从“画布内触发”扩展为“全局触发”，后续可能影响焦点策略。

