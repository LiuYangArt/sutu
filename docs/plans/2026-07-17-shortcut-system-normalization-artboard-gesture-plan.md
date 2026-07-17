# 快捷键系统规范化与 Artboard 导航手势清理计划

> 状态：待实施（可 handoff，审计结论与关键决策均已锁定）  
> 日期：2026-07-17  
> 范围：统一快捷键 Binding / Runtime、Artboard 浏览态导航手势、现有快捷键语义漂移治理  
> 依据：`docs/standards/unified-shortcuts.md`、`docs/standards/pointer-drag-session-model.md`  
> 复审：2026-07-17 已对照代码逐条核实审计结论，证据以 `file:line` 标注；原开放问题已关闭（见 §3.5）

## 0. Handoff 速览

### 0.1 一句话目标

让 Artboard 的 `Alt+Shift+左拖` 平移、`Ctrl+Alt+左拖` 缩放与 `Enter` 进入编辑全部经过统一快捷键系统（registry → binding → context/when gate → 用户可改绑），并修正 merge 命令的 registry 语义漂移与配置冲突时的整文件回退缺陷。

### 0.2 关键文件索引

| 文件 | 角色 |
| --- | --- |
| `src/shortcuts/binding.ts` | binding token 规范化、`keyboardEventToBinding` / `pointerEventToBinding` |
| `src/commands/bindings/defaultBindings.ts` | registry 默认绑定构建（`sanitizeBindings` 静默丢弃非法 token） |
| `src/commands/registry.ts` | 命令注册表（merge 漂移、Enter 默认绑定所在） |
| `src/commands/runtime.ts` | keyboard dispatch（`dispatchShortcutKeyboardEvent`）与 `executeCommandById`；新 Pointer dispatcher 落点 |
| `src/shortcuts/store.ts` | 绑定合并（`mergeKnownBindings`）、冲突回退、持久化 |
| `src/shortcuts/schema.ts` | `shortcuts.json` V1 解析 |
| `src/shortcuts/conflict.ts` | context 感知冲突检测（勿改动语义） |
| `src/components/Artboard/ArtboardWorkspace.tsx` | 996 行；Enter 旁路（686-710）与手写修饰键手势（722-745）所在 |
| `src/components/Artboard/ArtboardItemCard.tsx` | 卡片 pointerdown（`onStartMove` 内 `stopPropagation`） |
| `src/components/Canvas/canvasUi/pointerGestureSession.ts` | 现有右键手势会话；click 型命令例外，本次不动（见 §3.4） |
| `src/components/SettingsPanel/ShortcutKeysSettings.tsx` | 设置页录制（当前仅 keydown，159-198） |
| `src/components/Canvas/useKeyboardShortcuts.ts` | 初始化前 legacy fallback；merge 映射已与 canonical 一致，只补测试 |
| `src/components/LayerPanel/index.tsx` | 菜单 label；fallback 已与 canonical 一致，只补 parity 验证 |

### 0.3 已锁定决策（实施前无需再对齐）

1. 主 Enter 与 Numpad Enter 合并为单一逻辑键 `Enter`（§3.1）。
2. Artboard 手势默认绑定：`Alt+Shift+MouseLeft` 平移、`Ctrl+Alt+MouseLeft` 缩放，Windows/mac 相同（§3.2）。
3. Merge canonical：`mergeSelected = Ctrl+E`、`mergeAll = Ctrl+Alt+E`（mac 对应 Meta 系），`Ctrl+Alt+Shift+E` 作一个版本周期的兼容副绑定（§3.3）。
4. Pointer dispatcher 为 resolve-only 契约，不执行 `run`、不做 DOM 副作用；click 型 pointer 命令本次不迁移（§3.4）。
5. 配置冲突按 binding 粒度裁决，废除整文件回退（§3.5）。

### 0.4 执行纪律

- 每个 Task 先写/更新测试，再改实现；按 §9 顺序小步验证，验证命令见 §8。
- 不得扩大范围：发现必须触及 P2 session command（§2.3）或 click 型 pointer 命令时，停止并单独评估。
- 不创建分支、不提交、不推送。
- 完成判定：§7 验证矩阵全绿 + §8 code-change-verification standard profile 通过；未验证不得描述为完成。

## 1. 目标

本次不只修复 Artboard 的局部问题，而是补齐统一快捷键系统当前缺失的键盘与 Pointer 能力：

1. Artboard 浏览态中，无论鼠标从空白区域还是 Canvas 卡片上开始：
   - `Alt+Shift+左拖` 平移整个 Artboard；
   - `Ctrl+Alt+左拖` 以按下位置为中心，上下拖动缩放整个 Artboard。
2. `artboard.editSelected` 使用单一逻辑绑定 `Enter`，主键盘 Enter 与 Numpad Enter 均触发。
3. Pointer 手势与键盘一样经过 registry、context/when gate、用户 binding、冲突检测和设置页录制，不新增 Artboard 特例分发。
4. 修正已确认的快捷键声明、实际行为和 UI 提示不一致。
5. 明确控件/会话局部按键的边界，避免机械地全部塞进全局快捷键系统。

## 2. 审计结论（已核实）

### 2.1 P0

未发现 unified 初始化完成后仍并行执行同一全局 command 的路径。`useKeyboardShortcuts.ts:121-133` 检查 `isShortcutEventConsumed` 与 `initialized`，初始化后直接让位；`App.tsx`、`LayerPanel` 旧监听同样只在初始化前兜底。

### 2.2 P1：本次必须处理

| 问题 | 证据 | 影响 |
| --- | --- | --- |
| `Enter` 默认绑定无效 | `binding.ts:21-53` `normalizeKeyToken` 无 enter 分支 → `registry.ts:163` 的 `Enter` 被 `defaultBindings.ts:4` `sanitizeBindings` 静默丢弃 | 默认绑定消失，实际依赖组件旁路 |
| Numpad Enter 不进入 Canvas | `ArtboardWorkspace.tsx:688` 旁路只判断 `code === 'Enter'` | 两个 Enter 行为不一致 |
| Artboard 左拖手势旁路 | `ArtboardWorkspace.tsx:722-745` 直接检查 Alt/Shift/Ctrl；卡片起点时 `handleStartMove` 先 `stopPropagation`（764），workspace 收不到事件 | 卡片上 `Alt+Shift+拖` 变成 move-item，且用户无法改绑 |
| Binding 仅支持右键 | `binding.ts:135` `pointerEventToBinding` 只接受 `button === 2` | 无法表达统一的 `MouseLeft` 手势 |
| 设置页不能录制 Pointer binding | `ShortcutKeysSettings.tsx:159-198` 只捕获 `keydown` | 现有 `Shift+MouseRight` 也只能显示/导入，不能录制 |
| Pointer dispatch gate 不完整 | `runtime.ts:273-284` `executeCommandById` 只检查 `when`，不检查 context/editable/repeat/composition | 照抄现状会形成“半统一”路径 |
| 合并图层语义漂移 | `registry.ts:511` 把 `Ctrl+Alt+E` 给 mergeSelected；`useKeyboardShortcuts.ts:190-201`（仅初始化前生效）与 `LayerPanel/index.tsx:779-780` label 均将其视为 mergeAll | 初始化前后命令不同，UI 提示错误 |

补充核实：`useKeyboardShortcuts.ts` 与 `LayerPanel/index.tsx` 的 merge 语义本就与 §3.3 canonical 一致，**漂移只在 registry**；Task G 的代码改动因此收敛为 registry-only。

### 2.3 P2：分类治理，不在本次机械迁移

以下属于作用域内会话命令，后续可在 session command/context 模型成熟后迁移：

- Curves session 的本地 Undo/Redo；
- Curve point 的 Delete；
- Free Transform 的 Enter/Escape；
- Stroke Spline 的 Enter/Escape。

以下保持局部行为，并在规范中明确为例外：

- 输入框的 Enter 提交、Escape 回滚；
- Command Palette 的方向键/Enter/Escape；
- dialog、menu、quick panel 的 Escape 关闭；
- Space/Shift/Ctrl/Alt 的按下—保持—松开状态，如临时平移、线条约束、临时吸管；
- click 型 pointer 命令（`color.openQuickPicker`、`canvas.contextMenu`），见 §3.4。

它们是控件语义、held-key 生命周期或 click/drag 消歧，而当前 command binding 是一次性触发模型。机械迁移会扩大 Interface，并破坏会话 locality。

## 3. 已对齐的产品决策

### 3.1 Enter 合并

快捷键系统将主 Enter 和 Numpad Enter 视为同一个逻辑键 `Enter`：

- 设置页只显示一个 `Enter`；
- 录制任一物理 Enter 均保存为 `Enter`；
- runtime 收到 `code=Enter` 或 `code=NumpadEnter` 均生成 `Enter`；
- 用户改绑或清空一次，同时作用于两个物理 Enter。

本次不引入可区分 `NumpadEnter` 的 binding token。

### 3.2 Artboard 手势

- `artboard.panViewport`：默认 `Alt+Shift+MouseLeft`（Windows 与 mac 相同）；
- `artboard.zoomViewport`：默认 `Ctrl+Alt+MouseLeft`（Windows 与 mac 相同）；
- 仅在 `artboard-browse`、交互未阻塞时生效；
- 起点位于 Canvas 卡片时，导航手势优先于 `move-item`；
- 缩放中心固定为 pointerdown 位置（相对容器坐标），向上拖放大、向下拖缩小，沿用现有 `(originClientY - clientY) * 0.01` 乘法因子；
- 手势开始后锁定 action，拖动中修饰键变化不转移 ownership；
- 会话活跃期间忽略后续 pointerdown（多指/第二只笔不并行）。

### 3.3 Merge canonical binding

以可见的既有行为和 UI 习惯为准：

- `layer.mergeSelected`：Windows `Ctrl+E`，macOS `Meta+E`；
- `layer.mergeAll`：Windows `Ctrl+Alt+E`，macOS `Meta+Alt+E`；
- 移除 registry 中 `mergeSelected` 的错误 `Ctrl+Alt+E` 别名；
- 当前 `mergeAll` 的 Windows `Ctrl+Alt+Shift+E` 暂作兼容副绑定，保留一个版本周期：在该 binding 处加 `TODO` 注释标注“compat alias, remove in <实现时下一 minor 版本>”；
- legacy fallback 与 LayerPanel label 已与 canonical 一致（见 §2.2 补充核实），不改动逻辑，只建立 initialized 前后 parity 测试。

其他不冲突的迁移兼容键（如 Ctrl+Alt+D/T/H）本次不删除，只补语义测试，不顺手破坏用户肌肉记忆。

### 3.4 Pointer dispatcher 契约（锁定）

新统一入口定名 `dispatchShortcutPointerEvent(event: PointerEvent): { commandId: string } | null`，落在 `src/commands/runtime.ts`：

- **resolve-only**：只做 binding 解析与 gate，返回选中的 `commandId`；**不调用 `run`、不 `preventDefault`/`stopPropagation`、不写 consumed 标记**。DOM 副作用与 drag session 归调用方（Task E）。
- 复用 keyboard dispatch 的 `commandIdsByBinding` 查表、`buildRuntimeState`、`pickBestCommand`、`shouldRunCommand`（含 context priority、editable、repeat、composition、`when`）；repeat/editable/composition 对 PointerEvent 天然不命中，无需特判。
- `useShortcutStore.getState().recording === true` 时返回 `null`（与 keyboard 路径 `runtime.ts:253` 对齐，录制期间不触发命令）。
- 一个 pointerdown 只解析一次（调用方责任）；未命中返回 `null`，调用方不得 `preventDefault`，不得抢占卡片 move。
- `artboard.panViewport` / `artboard.zoomViewport` 的 `run` 为 no-op（`() => undefined`），仅作经统一 runtime 授权的 action 标识，与 `view.skysphereOrbit` 现状一致。

**click 型 pointer 命令例外（本次不迁移）**：`color.openQuickPicker`（`Shift+MouseRight`）与 `canvas.contextMenu` 仍走 `pointerGestureSession.ts` 旧路径。原因：其 click/drag 消歧依赖 pointerup 阈值判断（click 弹面板、drag 调笔刷/ orbit），迁入 pointerdown 解析会把快取面板改为按下即弹，构成行为回归。该例外写入 `docs/standards/unified-shortcuts.md`（Task H），后续随 P2 session command 模型一并处理。

### 3.5 配置冲突合并粒度（锁定，关闭原 §6.5/§11 开放问题）

事实核查结论：新 Artboard 命令使用 `MouseLeft` token，旧 `shortcuts.json` 不可能含有（旧 `normalizeBinding` 会丢弃），**新命令本身不会引发冲突**；真实风险是 `mergeAll` 新增 `Ctrl+Alt+E`：若用户的 `shortcuts.json` 写于 `layer.mergeAll` 命令存在之前，文件含 stale 的 `mergeSelected: [Ctrl+E, Ctrl+Alt+E]` 而无 mergeAll key，`mergeKnownBindings` 会给 mergeAll 补新默认 → 冲突 → `store.ts:159-167` 现有逻辑**整文件回退默认**，用户全部自定义静默丢失。

锁定方案（initialize 静默加载路径）：

1. 合并后对每个检测到的冲突 binding 按粒度裁决：
   - 冲突 binding 归“registry 默认绑定包含该 binding 的命令”所有；
   - 若双方默认都不含（纯用户互绑），归 `commandId` 字典序较小者；
   - 若双方默认都含，属 registry 自身 bug，由 Task A 的 registry 审计测试拦截，不在运行时特判；
   - 败方仅从合并结果中移除该冲突 binding，**其余自定义全部保留**；
2. 每次裁决输出 `console.warn` 诊断（含 binding、双方 commandId、归属）；
3. 废除 `initialize` 的整文件回退默认逻辑；
4. `importBindingsFromJson` 保持现状（用户主动导入时展示冲突并拒绝整体导入），不在本次改动。

## 4. 设计方案

### Task A：扩展 Binding 词汇、默认绑定诊断与冲突粒度

涉及：

- `src/shortcuts/binding.ts`
- `src/commands/bindings/defaultBindings.ts`
- `src/shortcuts/store.ts`
- `src/shortcuts/__tests__/binding.test.ts`
- store 合并测试（新增或并入现有 shortcuts 测试）

改动：

1. `normalizeKeyToken` 支持逻辑 `Enter`（`enter`/`return`）与 `MouseLeft`（同义 token 对齐 MouseRight 系列：`mouseleft`/`mouse-left`/`mouse left`/`leftmouse`/`left-click`/`leftclick`/`leftbutton`/`mouse1`）。
2. `resolveKeyFromKeyboardEvent` 在 switch 中显式映射 `Enter`、`NumpadEnter` → `Enter`。
3. `pointerEventToBinding` 支持 `button === 0` → `MouseLeft`、`button === 2` → `MouseRight`，其余返回 `null`。
4. display formatter 输出 `Mouse Left` / `Mouse Right`；`Enter` 显示为 `Enter`。
5. 默认 binding 构建时，非法 registry binding 不再无声消失：`sanitizeBindings` 丢弃非空字符串时输出 `console.warn` 诊断；新增测试断言 `getCommandDefinitions()` 全部 default bindings 均可 `normalizeBinding` 成功（防回归）。
6. 按 §3.5 改造 `initialize` 的冲突回退为 binding 粒度裁决，并配 §7.6 测试。

不升级 `shortcuts.json` schema；新 token 是 V1 string binding 的向后兼容扩展。

### Task B：提供 resolve-only 的 Pointer shortcut dispatcher

涉及：

- `src/commands/runtime.ts`
- `src/commands/types.ts`（如返回值类型需要导出）
- 新增 runtime 测试

实现 `dispatchShortcutPointerEvent`，契约见 §3.4。要求：

1. 复用 keyboard dispatch 的 binding lookup、`buildRuntimeState`、`pickBestCommand`、`shouldRunCommand`、context priority。
2. `recording === true` 返回 `null`。
3. 不调用 `run`、不做 `preventDefault`/`stopPropagation`、不写 consumed 标记。
4. 不以 `executeCommandById` 代替 shortcut dispatch。
5. click 型命令不经过本入口（§3.4 例外），`pointerGestureSession.ts` 本次不改动。
6. 测试覆盖：命中返回 `commandId`；modal/palette 激活、`when` 拒绝、未绑定、recording 时返回 `null`；一个 pointerdown 最多选中一个 command。

### Task C：让 Shortcut Keys 设置页可录制 Pointer binding

涉及：

- `src/components/SettingsPanel/ShortcutKeysSettings.tsx`
- 对应设置页测试
- 补充双语 i18n 提示（capture hint 需说明可录制鼠标键）

要求：

1. capture mode 在 window capture 阶段同时监听 keyboard `keydown` 与 Pointer `pointerdown`。
2. `pointerdown` 的 target 位于 `.shortcut-keys-settings` 内可交互控件（`button`/`input`/`a`/`[role="button"]`）时**忽略且不拦截**，保证录制中仍可点击保存/取消/关闭。
3. 其余 target：`button === 0/2` 经 `pointerEventToBinding` 录制（replace/append 语义同键盘），并 `preventDefault + stopPropagation`；其他 button 拦截但忽略，保持捕获态。
4. “开始新增/替换”的那次点击由 effect 挂载时序天然排除（listener 在 click 之后才 attach），补一条测试锁定该行为。
5. 继续走 `uniqueNormalizedBindings` 与现有冲突检测；Escape 退出捕获逻辑不变。
6. `Shift+MouseRight` 和两个 Artboard 手势均可录制、替换、清空、导入、导出。

### Task D：注册 Artboard 导航命令与执行 gate

涉及：

- `src/commands/registry.ts`
- `src/locales/en-US.json`
- `src/locales/zh-CN.json`
- registry/runtime 测试

新增：

1. `artboard.panViewport`：`contexts: ['artboard']`，`category: 'view'`，`visibility: 'user'`，`defaultBindings: { windows: ['Alt+Shift+MouseLeft'], mac: ['Alt+Shift+MouseLeft'] }`，`run: () => undefined`（resolve-only 授权标识，拖拽实现在 Artboard viewport module）。
2. `artboard.zoomViewport`：同上，默认 `Ctrl+Alt+MouseLeft`。
3. 二者 `when`：`useArtboardStore.getState().appMode === 'artboard-browse'` 且 `canvasEntryState !== 'persisting-board'`。
4. `artboard.editSelected` 增加 `when`：浏览态、`canvasEntryState !== 'persisting-board'`、存在 `selectedItemId`。默认 binding 仍只写 `['Enter']`。
5. i18n：`commands.artboard.panViewport` / `commands.artboard.zoomViewport` 双语 key 同步补齐。

### Task E：统一 Artboard Pointer ownership

涉及：

- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/ArtboardItemCard.tsx`
- `src/components/Artboard/ArtboardWorkspace.test.tsx`
- 提取职责明确的 Artboard pointer gesture 模块（如 `artboardViewportGesture.ts`），避免继续扩大 996 行文件

**实现前提**：卡片 `handleStartMove` 在 bubble 阶段 `stopPropagation`（`ArtboardWorkspace.tsx:764`），workspace 的 `onPointerDown` 收不到卡片起点事件。导航手势要优先于 move-item，**必须在容器 capture 阶段解析**（`onPointerDownCapture` 或等价 capture listener）。

pointerdown（capture 阶段）顺序：

1. `artboardInteractionsBlocked` → 直接 return（不 `preventDefault`）；
2. `interactionRef.current` 非空（会话活跃）→ 忽略新 pointerdown（§3.2 多指规则）；
3. `dispatchShortcutPointerEvent(event.nativeEvent)`：
   - 命中 pan/zoom → `preventDefault + stopPropagation`，`flushTransientRuntime()`，`selectItem(null)`，清理 guides/transient item 状态，建立对应 viewport drag session；
   - 未命中 → 放行：卡片起点走现有 `move-item`（bubble 阶段）；空白起点执行现有取消选择逻辑；
4. 删除组件内手写 Alt/Shift/Ctrl 判定。保留 Space held-pan 和右键 pan：二者是暂态兼容交互；若未来要求可改键，再扩展 held gesture 模型。

会话规则：

- 追踪 `pointerId`，建立 session 时对容器 `setPointerCapture`（保证 pointerup/cancel 送达）；
- `pointerup` 正常提交一次 viewport；
- `pointercancel`、`lostpointercapture`、`blur` 清理 transient viewport，**不提交**（行为变化：现状 pointercancel 会 commit，见 `ArtboardWorkspace.tsx:571-573`；已核实现有测试 `ArtboardWorkspace.test.tsx:197-235` 仅断言监听器注册数量，不受该语义变化影响）；
- 不以 `pointerleave` 结束；
- 不因拖动中修饰键变化切换 pan/zoom。

### Task F：删除 Artboard Enter 旁路

涉及：

- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/ArtboardWorkspace.test.tsx`
- runtime/feature tests

删除 `handleEnterKeyDown` effect（`ArtboardWorkspace.tsx:681-710`）。测试必须通过真实 runtime 触发 command，不能直接调用 store action 伪造通过。

本任务与 Task B–E 无依赖，可提前或并行进行，但依赖 Task A 的 Enter token 支持与 Task D 的 `when` gate。

### Task G：修正 Merge 漂移并建立 parity

涉及：

- `src/commands/registry.ts`
- `src/commands/registry.test.ts`
- `src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts`

改动（按 §2.2 补充核实收敛）：

1. `registry.ts:511` `mergeSelected` Windows 默认改为 `['Ctrl+E']`；`registry.ts:523` `mergeAll` Windows 默认改为 `['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E']`（副绑定加 §3.3 的 TODO 注释）；mac 不变。
2. `useKeyboardShortcuts.ts` 与 `LayerPanel/index.tsx` **不改逻辑**（已与 canonical 一致）。
3. 新增表驱动 parity 测试，覆盖 initialized 前后 `Ctrl+E`/`Ctrl+Alt+E`/`Ctrl+Alt+Shift+E` 的命令归属。

### Task H：规范与审计护栏

涉及：

- `docs/standards/unified-shortcuts.md`
- `src/components/Canvas/canvasUi/pointerGestureSession.ts`（仅加注释指向规范例外条目）
- 测试或轻量审计脚本（优先测试）

补充：

1. 一次性 command shortcut、Pointer shortcut（resolve-only，drag 型）、click 型 pointer 例外、held modifier、控件局部键盘语义的边界。
2. Pointer shortcut 必须经过统一 dispatcher，禁止组件直接根据 modifiers 决定可编辑手势。
3. registry 所有 default binding 必须可规范化。
4. 用户可见 Pointer binding 必须可在设置页录制。
5. 初始化前 fallback 必须与 registry canonical 语义保持 parity。
6. 局部 session command 若继续旁路，必须有明确作用域、生命周期和测试。
7. 登记 §3.4 click 型例外：`color.openQuickPicker`、`canvas.contextMenu` 暂留 `pointerGestureSession.ts`，迁移条件为 session command 模型成熟。

## 5. 数据流

```text
Keyboard keydown
  -> keyboardEventToBinding            (Enter/NumpadEnter 统一为 Enter)
  -> binding lookup
  -> context / when / editable / repeat gate
  -> command.run

Pointer pointerdown (drag 型)
  -> dispatchShortcutPointerEvent      (resolve-only：recording 检查 + binding lookup + 同一套 gate)
  -> { commandId } | null
  -> 调用方（Artboard）命中后 preventDefault + 建立 pan/zoom drag session
  -> pointermove 更新 transient viewport
  -> pointerup 单次提交；pointercancel/lostcapture/blur 回滚不提交
```

Canvas 卡片不再自行猜测修饰键含义；它只在统一 dispatcher 未取得 ownership 时处理 `move-item`。

## 6. 配置兼容与失败处理

1. `shortcuts.json` schema 保持 V1；旧文件无需迁移。
2. 旧配置没有新 Artboard command 时，`mergeKnownBindings` 自动补默认绑定。
3. 用户对 merge command 的显式自定义保持用户值；canonical 只影响默认/重置。注意：stale 默认（旧版本写入文件的 `mergeSelected: [Ctrl+E, Ctrl+Alt+E]`）无法与显式自定义区分，按用户值保留，由 §3.5 裁决冲突。
4. 导入未知 token 时沿用 warning + 丢弃（schema 层对未知 command 与非法 token 已有 warning，本次为 registry 默认构建补齐同等诊断）。
5. 冲突合并粒度：按 §3.5 执行，禁止整文件无提示覆盖。
6. Pointer 会话异常结束时回滚 transient 状态；仅正常 pointerup 提交。
7. command run 抛错时补充 command id 上下文，不引入 silent fallback。

## 7. 验证矩阵

### 7.1 Binding 与 Store

- `normalizeBinding('Enter') === 'Enter'`
- 主 Enter / Numpad Enter 均生成 `Enter`
- MouseLeft/MouseRight 及 modifier 顺序规范化
- registry 全部 default bindings 可规范化（防回归审计测试）
- 设置页可录制、替换、追加 Pointer binding
- 设置页录制中点击行内保存/取消按钮不被误录为 `MouseLeft`
- 开始录制的那次点击不被误录
- 导入/导出 roundtrip 保留 Mouse token

### 7.2 Runtime

- Keyboard 与 Pointer 共用 context priority 和 `when`
- modal/palette 激活时 Pointer dispatch 返回 `null`
- blocked/inline-edit 时不消费 Artboard 手势
- recording 状态时 Pointer dispatch 返回 `null`
- 未绑定手势返回 `null` 且不抢 pointer ownership
- 一个 pointerdown 最多选中一个 command

### 7.3 Artboard

起点“空白/Canvas 卡片”均覆盖：

- `Alt+Shift+左拖` 只改变 viewport offset，不改变 item transform
- `Ctrl+Alt+左拖` 只改变 viewport scale/offset，中心固定
- 普通左拖仍移动 Canvas
- Space+左拖与右键拖保持现状
- 会话活跃期间第二个 pointerdown 被忽略
- pointerId 不匹配不更新
- pointerup 正常提交一次
- pointercancel/lostcapture/blur 清理且不提交
- 交互阻塞态完全不触发
- 用户在设置页改绑/清空 pan/zoom binding 后，对应手势按新绑定生效/失效

### 7.4 Enter

- 选中 Canvas：主 Enter 与 Numpad Enter 各进入一次
- 未选中、输入框、IME composing、repeat、持久化阻塞、inline edit 不触发
- 用户清空 binding 后两种 Enter 都不触发
- 无双分发

### 7.5 Merge parity

- initialized 前后 `Ctrl+E` 均为 mergeSelected
- initialized 前后 `Ctrl+Alt+E` 均为 mergeAll
- 兼容副绑定 `Ctrl+Alt+Shift+E` 在约定周期内仍为 mergeAll
- LayerPanel 显示来自 `useShortcutLabel`，fallback 与 canonical 一致

### 7.6 冲突合并粒度（§3.5）

- stale 默认场景：loaded 含 `mergeSelected: [Ctrl+E, Ctrl+Alt+E]`、无 mergeAll key、另有用户自定义（如 `tool.brush: [U]`）→ initialize 后 mergeAll 获得新默认 `Ctrl+Alt+E`，mergeSelected 保留 `Ctrl+E`、移除 `Ctrl+Alt+E`，`tool.brush: [U]` 不受影响，并输出 warn 诊断
- 用户互绑场景：两命令默认均不含的 binding 被用户绑到两者 → 归 commandId 字典序较小者，另一方移除并诊断
- 不再出现整文件回退默认

## 8. 验证命令

实施中按小步运行：

```powershell
pnpm -s test -- src/shortcuts/__tests__/binding.test.ts
pnpm -s test -- src/shortcuts
pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts
pnpm -s test -- src/components/Artboard/ArtboardWorkspace.test.tsx
pnpm -s test -- src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts
pnpm -s test -- src/commands/registry.test.ts
```

完成前执行：

```powershell
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --paths "src/shortcuts,src/commands,src/components/Artboard,src/components/SettingsPanel/ShortcutKeysSettings.tsx,src/components/Canvas/useKeyboardShortcuts.ts,src/components/LayerPanel,src/locales" --json
```

若 standard 因既有无关问题失败，保留机器可读输出并报告失败项；不得把未验证描述为完成。

## 9. 实施顺序

1. Task A：Binding 词汇、registry default 审计测试、§3.5 冲突粒度。
2. Task B：resolve-only Pointer dispatcher。
3. Task C：设置页 Pointer 录制。
4. Task D：Artboard commands 与 gate。
5. Task E：Artboard ownership 和 drag session。
6. Task F：删除 Enter 旁路（依赖 A/D，与 B–E 无依赖，可提前或并行）。
7. Task G：Merge canonical 对齐与 parity 测试。
8. Task H：更新规范、定向测试与 code-change-verification。

每一步先写/更新测试，再修改实现；若发现必须扩展到 P2 session command 或 click 型 pointer 命令，停止并单独评估，不顺手扩大范围。

## 10. 非目标

- 不把所有 Enter/Escape 都改成全局 command。
- 不把 held Space/Shift/Ctrl/Alt 强行建模为一次性 shortcut。
- 不迁移 click 型 pointer 命令（`color.openQuickPicker`、`canvas.contextMenu`），仅登记为例外。
- 不修改 `importBindingsFromJson` 的导入冲突交互。
- 不修改 Canvas 绘画输入主链路或 Unified Ingress Router。
- 不重构整个 Command Palette、Curves、Free Transform 或 Stroke Spline。
- 不创建分支、不提交、不推送。

## 11. 开放问题

无。原“新增 command 与旧 `shortcuts.json` 合并冲突时的回退粒度”问题已按 §3.5 锁定为 binding 粒度裁决并废除整文件回退。
