# 快捷键系统规范化与 Artboard 导航手势清理计划

> 状态：待实施（可 handoff，审计结论与关键决策均已锁定）  
> 日期：2026-07-17  
> 范围：统一快捷键 Binding / Runtime、Artboard 浏览态导航手势、现有快捷键语义漂移治理  
> 依据：`docs/standards/unified-shortcuts.md`、`docs/standards/pointer-drag-session-model.md`  
> 复审：2026-07-17 已按 handoff 可执行性对照代码复核；证据行号是当日快照，实施时应以符号名搜索定位；原开放问题已关闭（见 §3.5）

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
| `src/hooks/usePointerDrag.ts` | 项目连续拖拽统一 lifecycle；Task E 优先评估扩展复用 |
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
6. `Enter` command 必须沿用 Artboard 现有 `flushTransientRuntime() -> enterSelectedCanvas()` 顺序；统一 runtime 不能绕过 workspace 的 transient flush（§3.1、Task D/F）。
7. Pointer 命令只接受 primary pointerdown；设备无关，不把 touch/pen 自动排除（§3.2、§3.4）。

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
- command 的 `run` 不能直接调用 store：workspace 挂载时注册一个 Artboard action bridge，使 command 复用现有 `flushTransientRuntime()` 后再 `enterSelectedCanvas()`；卸载时清理 bridge。toolbar/double-click 继续复用同一 handler。

本次不引入可区分 `NumpadEnter` 的 binding token。

### 3.2 Artboard 手势

- `artboard.panViewport`：默认 `Alt+Shift+MouseLeft`（Windows 与 mac 相同）；
- `artboard.zoomViewport`：默认 `Ctrl+Alt+MouseLeft`（Windows 与 mac 相同）；
- 仅在 `artboard-browse`、交互未阻塞时生效；
- 起点位于 Canvas 卡片时，导航手势优先于 `move-item`；
- 缩放中心固定为 pointerdown 位置（相对容器坐标），向上拖放大、向下拖缩小，沿用现有 `(originClientY - clientY) * 0.01` 乘法因子；
- 手势开始后锁定 action，拖动中修饰键变化不转移 ownership；
- 会话活跃期间忽略后续 pointerdown（多指/第二只笔不并行）。
- 只接受 `event.isPrimary === true`；`pointerType` 不限（mouse/pen/touch 的同一 binding 语义一致）。

### 3.3 Merge canonical binding

以可见的既有行为和 UI 习惯为准：

- `layer.mergeSelected`：Windows `Ctrl+E`，macOS `Meta+E`；
- `layer.mergeAll`：Windows `Ctrl+Alt+E`，macOS `Meta+Alt+E`；
- 移除 registry 中 `mergeSelected` 的错误 `Ctrl+Alt+E` 别名；
- 当前 `mergeAll` 的 Windows `Ctrl+Alt+Shift+E` 暂作兼容副绑定，保留到 `0.22.0` 发布；在该 binding 处加 `TODO(0.23.0)` 注释，进入 `0.23.0` 开发时删除。版本基线来自 `package.json` 当前 `0.21.1`；
- legacy fallback 与 LayerPanel label 已与 canonical 一致（见 §2.2 补充核实），不改动逻辑，只建立 initialized 前后 parity 测试。

其他不冲突的迁移兼容键（如 Ctrl+Alt+D/T/H）本次不删除，只补语义测试，不顺手破坏用户肌肉记忆。

### 3.4 Pointer dispatcher 契约（锁定）

新统一入口定名 `dispatchShortcutPointerEvent(event: PointerEvent): { commandId: string } | null`，落在 `src/commands/runtime.ts`：

- **resolve-only**：只做 binding 解析与 gate，返回选中的 `commandId`；**不调用 `run`、不 `preventDefault`/`stopPropagation`、不写 consumed 标记**。DOM 副作用与 drag session 归调用方（Task E）。
- 复用 keyboard dispatch 的 `commandIdsByBinding` 查表、`buildRuntimeState`、`pickBestCommand`、`shouldRunCommand`（含 context priority、editable、repeat、composition、`when`）；repeat/editable/composition 对 PointerEvent 天然不命中，无需特判。
- `event.type !== 'pointerdown'` 或 `event.isPrimary === false` 时返回 `null`；调用方不得拿 pointermove/up 重复 resolve。
- `useShortcutStore.getState().recording === true` 时返回 `null`（与 keyboard 路径 `runtime.ts:253` 对齐，录制期间不触发命令）。
- 一个 pointerdown 只解析一次（调用方责任）；未命中返回 `null`，调用方不得 `preventDefault`，不得抢占卡片 move。
- `artboard.panViewport` / `artboard.zoomViewport` 的 `run` 为 no-op（`() => undefined`），仅作经统一 runtime 授权的 action 标识，与 `view.skysphereOrbit` 现状一致。

**click 型 pointer 命令例外（本次不迁移）**：`color.openQuickPicker`（`Shift+MouseRight`）与 `canvas.contextMenu` 仍走 `pointerGestureSession.ts` 旧路径。原因：其 click/drag 消歧依赖 pointerup 阈值判断（click 弹面板、drag 调笔刷/ orbit），迁入 pointerdown 解析会把快取面板改为按下即弹，构成行为回归。该例外写入 `docs/standards/unified-shortcuts.md`（Task H），后续随 P2 session command 模型一并处理。

### 3.5 配置冲突合并粒度（锁定，关闭原 §6.5/§11 开放问题）

事实核查结论：新 Artboard 命令使用 `MouseLeft` token，旧 `shortcuts.json` 不可能含有（旧 `normalizeBinding` 会丢弃），**新命令本身不会引发冲突**；真实风险是 `mergeAll` 新增 `Ctrl+Alt+E`：若用户的 `shortcuts.json` 写于 `layer.mergeAll` 命令存在之前，文件含 stale 的 `mergeSelected: [Ctrl+E, Ctrl+Alt+E]` 而无 mergeAll key，`mergeKnownBindings` 会给 mergeAll 补新默认 → 冲突 → `store.ts:159-167` 现有逻辑**整文件回退默认**，用户全部自定义静默丢失。

锁定方案（initialize 静默加载路径）：

1. 合并后对每个检测到的冲突 binding 按粒度裁决：
   - 按 binding 汇总全部 contenders；候选排序为“registry 默认含该 binding”优先，其次 `commandId` 字典序；
   - 依序构造 context-aware winner set：候选与现有 winners 的 contexts 均不相交则保留，否则为 loser；因此同一 binding 可继续存在于互不相交的 contexts；
   - 若两个 registry 默认候选 contexts 相交，属 registry 自身 bug，由 Task A 的 registry 审计测试拦截；helper 仍应抛错，不在运行时猜测 owner；
   - loser 仅移除该冲突 binding，**其余自定义全部保留**；
2. 裁决按 binding 一次处理全部 contenders，避免三方冲突受 pair 顺序影响；命令和 binding 均先排序，保证结果与 warn 顺序确定；
3. 裁决完成后重新运行 `detectAllShortcutConflicts` 并断言为空；若仍有冲突，抛出带剩余冲突上下文的错误，不静默回退；
4. 每次裁决输出 `console.warn` 诊断（含 binding、全部 contenders、winners、losers、发生碰撞的 contexts、裁决理由）；
5. 废除 `initialize` 的整文件回退默认逻辑；裁决结果只进入内存，不在 initialize 阶段自动覆写 `shortcuts.json`，避免启动即产生外部写入；
6. `importBindingsFromJson` 保持现状（用户主动导入时展示冲突并拒绝整体导入），不在本次改动。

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
6. 将冲突裁决提取为可纯测的 helper（建议 `src/shortcuts/mergeBindings.ts`），输入 defaults/loaded/definitions，输出 bindings + diagnostics；`initialize` 只负责加载、调用和打印 diagnostics。
7. 按 §3.5 改造 `initialize` 的冲突回退为 binding 粒度裁决，并配 §7.6 测试；补三方冲突、跨 context 不冲突、结果与输入枚举顺序无关、二次检测为空。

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
6. 测试覆盖：命中返回 `commandId`；modal/palette 激活、`when` 拒绝、未绑定、recording、非 pointerdown、非 primary pointer 时返回 `null`；一个 pointerdown 最多选中一个 command。

### Task C：让 Shortcut Keys 设置页可录制 Pointer binding

涉及：

- `src/components/SettingsPanel/ShortcutKeysSettings.tsx`
- 对应设置页测试
- 补充双语 i18n 提示（capture hint 需说明可录制鼠标键）

要求：

1. capture mode 在 window capture 阶段同时监听 keyboard `keydown` 与 Pointer `pointerdown`。
2. `pointerdown` 的 target 命中任意可交互控件（`button`/`input`/`select`/`textarea`/`a`/`[role="button"]`）时**忽略且不拦截**；不能限定在 `.shortcut-keys-settings` 内，否则设置面板外层关闭按钮会被误录/拦截。保证录制中仍可点击保存、取消、关闭和其他设置导航。
3. 其余 target：仅 primary `pointerdown` 的 `button === 0/2` 经 `pointerEventToBinding` 录制（replace/append 语义同键盘），并 `preventDefault + stopPropagation`；其他 button 拦截但忽略，保持捕获态。
4. “开始新增/替换”的那次点击由 effect 挂载时序天然排除（listener 在 click 之后才 attach），补一条测试锁定该行为。
5. 继续走 `uniqueNormalizedBindings` 与现有冲突检测；Escape 退出捕获逻辑不变。
6. `Shift+MouseRight` 和两个 Artboard 手势均可录制、替换、清空、导入、导出。

### Task D：注册 Artboard 导航命令与执行 gate

涉及：

- `src/commands/registry.ts`
- `src/components/Artboard/ArtboardWorkspace.tsx`（注册/清理 Enter action bridge）
- `src/locales/en-US.json`
- `src/locales/zh-CN.json`
- registry/runtime 测试

新增：

1. `artboard.panViewport`：`contexts: ['artboard']`，`category: 'view'`，`visibility: 'user'`，`defaultBindings: { windows: ['Alt+Shift+MouseLeft'], mac: ['Alt+Shift+MouseLeft'] }`，`run: () => undefined`（resolve-only 授权标识，拖拽实现在 Artboard viewport module）。
2. `artboard.zoomViewport`：同上，默认 `Ctrl+Alt+MouseLeft`。
3. 二者 `when`：`useArtboardStore.getState().appMode === 'artboard-browse'` 且 `canvasEntryState !== 'persisting-board'`；inline edit 已由 appMode 排除。若后续出现其他阻塞原因，先把它提升为 store 可读的 domain gate，不能让 registry import React component state。
4. `artboard.editSelected` 增加 `when`：浏览态、`canvasEntryState !== 'persisting-board'`、存在 `selectedItemId`。默认 binding 仍只写 `['Enter']`；`run` 调用由 workspace 注册的 action bridge，bridge 未注册时抛出带 command id 的错误。
5. workspace 的 action bridge 调用现有 `handleEnterSelectedCanvas`，确保 `flushTransientRuntime()` 先于 `enterSelectedCanvas()`；effect cleanup 删除 bridge，防止 StrictMode/HMR 残留。不得直接把 flush 能力塞入 Zustand store。
6. i18n：`commands.artboard.panViewport` / `commands.artboard.zoomViewport` 双语 key 同步补齐。

### Task E：统一 Artboard Pointer ownership

涉及：

- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/ArtboardItemCard.tsx`
- `src/components/Artboard/ArtboardWorkspace.test.tsx`
- 优先扩展 `src/hooks/usePointerDrag.ts` 以满足 session lifecycle；若 Artboard 的 transient commit/rollback 契约无法干净表达，再提取职责明确的 Artboard adapter（如 `artboardViewportGesture.ts`），并在实现说明中记录为何不复用 hook，避免继续扩大 996 行文件

**实现前提**：卡片 `handleStartMove` 在 bubble 阶段 `stopPropagation`（`ArtboardWorkspace.tsx:764`），workspace 的 `onPointerDown` 收不到卡片起点事件。导航手势要优先于 move-item，**必须在容器 capture 阶段解析**（`onPointerDownCapture` 或等价 capture listener）。

pointerdown（capture 阶段）顺序：

1. `artboardInteractionsBlocked` → 直接 return（不 `preventDefault`）；
2. 非 primary pointer → 直接 return；`interactionRef.current` 非空（会话活跃）→ `preventDefault + stopPropagation` 后 return，确保第二个 pointer 不会继续冒泡成 item move 或改变选择（§3.2 多指规则）；
3. 右键或 `Space+左键` 走现有暂态 pan，保持当前行为；
4. 其余 primary pointerdown 调用 `dispatchShortcutPointerEvent(event.nativeEvent)`：
   - 命中 pan/zoom → `preventDefault + stopPropagation`，`flushTransientRuntime()`，`selectItem(null)`，清理 guides/transient item 状态，建立对应 viewport drag session；
   - 未命中 → 放行：卡片起点走现有 `move-item`（bubble 阶段）；空白起点执行现有取消选择逻辑；
5. 删除组件内 Artboard pan/zoom 的手写 Alt/Shift/Ctrl 判定。保留 Space held-pan 和右键 pan：二者是暂态兼容交互；若未来要求可改键，再扩展 held gesture 模型。

会话规则：

- 追踪 `pointerId`，建立 **所有 Artboard drag session（pan/zoom/move-item）** 时对容器 `setPointerCapture`，并把 move/up/cancel/lostcapture 生命周期统一落在容器或同一个 session helper；不要同时保留 window listener 与 pointer capture 两套终止路径；
- `pointerup` 正常提交一次对应结果（viewport 或 item transform）；
- 正常 pointerup 先从 `interactionRef` 取出并清空 session，再 release capture；随后到达的 `lostpointercapture` 必须幂等 no-op；
- `pointercancel`、意外 `lostpointercapture`、`blur` 对 viewport 清理 transient viewport，**不提交**；对 move-item 清理 transient transform/guides，**不提交**。这是全体 Artboard drag 的一致取消语义（现状 pointercancel 会 commit，见 `ArtboardWorkspace.tsx:571-573`）；
- 不以 `pointerleave` 结束；
- 不因拖动中修饰键变化切换 pan/zoom。

注意：现有 `ArtboardWorkspace.test.tsx:188-235` 的 “window pointer listeners stable” 测试将因生命周期改为 pointer capture 而失效，不能仅沿用原断言；应替换为 capture、单次提交与取消回滚的行为测试。

### Task F：删除 Artboard Enter 旁路

涉及：

- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/ArtboardWorkspace.test.tsx`
- runtime/feature tests

删除 `handleEnterKeyDown` effect（`ArtboardWorkspace.tsx:681-710`）。保留并注册 `handleEnterSelectedCanvas` action bridge，使 keyboard command、toolbar 与 double-click 都遵守 transient flush 顺序。测试必须通过真实 runtime 触发 command，不能直接调用 store action伪造通过；另断言 flush 在 enter 前发生。

本任务与 Task B/C/E 无依赖，可在 Task D 完成后立即进行；依赖 Task A 的 Enter token 支持与 Task D 的 `when` gate/action bridge。

### Task G：修正 Merge 漂移并建立 parity

涉及：

- `src/commands/registry.ts`
- `src/commands/registry.test.ts`
- `src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts`

改动（按 §2.2 补充核实收敛）：

1. `registry.ts:511` `mergeSelected` Windows 默认改为 `['Ctrl+E']`；`registry.ts:523` `mergeAll` Windows 默认改为 `['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E']`（副绑定加 §3.3 的 `TODO(0.23.0)` 注释）；mac 不变。
2. `useKeyboardShortcuts.ts` 与 `LayerPanel/index.tsx` **不改逻辑**（已与 canonical 一致）。
3. 新增表驱动 parity 测试，覆盖 initialized 前后 `Ctrl+E`/`Ctrl+Alt+E`/`Ctrl+Alt+Shift+E` 的命令归属；测试事件显式固定 Windows 语义（`ctrlKey`），mac 另由 registry default 断言覆盖，避免把运行测试的宿主 OS 当产品平台。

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
  -> primary/type gate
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
6. initialize 裁决后的有效配置仅进入内存；不自动写回用户文件。用户下一次显式保存/重置/导入时再按既有持久化路径写入。
7. Pointer 会话异常结束时回滚 viewport 与 item transform transient 状态；仅正常 pointerup 提交。
8. command run 抛错时补充 command id 上下文，不引入 silent fallback；异步 command 的 rejection 必须保留原 cause/stack。
9. `Ctrl+Alt+MouseLeft` 在部分 Linux/桌面环境可能被窗口管理器占用；本产品当前 Windows/mac 目标不阻塞实施，但 QA 若发现 OS 抢占，应记录为平台限制，不在组件内加旁路。

## 7. 验证矩阵

### 7.1 Binding 与 Store

- `normalizeBinding('Enter') === 'Enter'`
- 主 Enter / Numpad Enter 均生成 `Enter`
- MouseLeft/MouseRight 及 modifier 顺序规范化
- registry 全部 default bindings 可规范化（防回归审计测试）
- 设置页可录制、替换、追加 Pointer binding
- 设置页录制中点击行内保存/取消及面板外层关闭/导航控件不被误录为 `MouseLeft`
- 开始录制的那次点击不被误录
- 导入/导出 roundtrip 保留 Mouse token

### 7.2 Runtime

- Keyboard 与 Pointer 共用 context priority 和 `when`
- modal/palette 激活时 Pointer dispatch 返回 `null`
- blocked/inline-edit 时不消费 Artboard 手势
- recording 状态时 Pointer dispatch 返回 `null`
- 非 pointerdown、非 primary pointer 返回 `null`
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
- pointerup 后的 lostcapture 幂等，不重复提交/清理
- pointercancel/lostcapture/blur 对 viewport 与 move-item 均清理且不提交
- 交互阻塞态完全不触发
- 用户在设置页改绑/清空 pan/zoom binding 后，对应手势按新绑定生效/失效

### 7.4 Enter

- 选中 Canvas：主 Enter 与 Numpad Enter 各进入一次
- 未选中、输入框、IME composing、repeat、持久化阻塞、inline edit 不触发
- 用户清空 binding 后两种 Enter 都不触发
- 无双分发
- command、toolbar、double-click 均先 flush transient runtime，再 enter；workspace bridge 卸载后无残留

### 7.5 Merge parity

- initialized 前后 `Ctrl+E` 均为 mergeSelected
- initialized 前后 `Ctrl+Alt+E` 均为 mergeAll
- 兼容副绑定 `Ctrl+Alt+Shift+E` 在约定周期内仍为 mergeAll
- LayerPanel 显示来自 `useShortcutLabel`，fallback 与 canonical 一致

### 7.6 冲突合并粒度（§3.5）

- stale 默认场景：loaded 含 `mergeSelected: [Ctrl+E, Ctrl+Alt+E]`、无 mergeAll key、另有用户自定义（如 `tool.brush: [U]`）→ initialize 后 mergeAll 获得新默认 `Ctrl+Alt+E`，mergeSelected 保留 `Ctrl+E`、移除 `Ctrl+Alt+E`，`tool.brush: [U]` 不受影响，并输出 warn 诊断
- 用户互绑场景：两命令默认均不含的 binding 被用户绑到两者 → 归 commandId 字典序较小者，另一方移除并诊断
- 三方同 binding 冲突 → 只保留一个 deterministic owner；输入对象枚举顺序改变时结果与 diagnostics 顺序不变
- 同 binding 但 contexts 不相交 → 不裁决、不删除
- 裁决后再次检测冲突为空；initialize 不写回 `shortcuts.json`
- 不再出现整文件回退默认

## 8. 验证命令

实施中按小步运行：

```powershell
pnpm -s test -- src/shortcuts/__tests__/binding.test.ts
pnpm -s test -- src/shortcuts src/commands/runtime.test.ts
pnpm -s test -- tests/features/m6-6-m6-6-settings-shortcut-keys.feature.ts
pnpm -s test -- src/components/SettingsPanel/ShortcutKeysSettings.test.tsx
pnpm -s test -- src/components/Artboard/ArtboardWorkspace.test.tsx
pnpm -s test -- src/components/Canvas/__tests__/useKeyboardShortcuts.test.ts
pnpm -s test -- src/commands/registry.test.ts
```

完成前执行：

```powershell
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --paths "src/shortcuts,src/commands,src/components/Artboard,src/components/SettingsPanel/ShortcutKeysSettings.tsx,src/components/Canvas/useKeyboardShortcuts.ts,src/components/LayerPanel,src/locales" --json
```

上面的 runtime/store/设置页测试文件若仓库尚无，则按 Task A–C 新建并保持路径与命令一致；不要把本计划误当成现有文件清单。

若 standard 因既有无关问题失败，保留机器可读输出并报告失败项；不得把未验证描述为完成。

## 9. 实施顺序

1. Task A：Binding 词汇、registry default 审计测试、§3.5 冲突粒度。
2. Task B：resolve-only Pointer dispatcher。
3. Task C：设置页 Pointer 录制。
4. Task D：Artboard commands 与 gate。
5. Task F：删除 Enter 旁路并接通 action bridge（依赖 A/D）。
6. Task E：Artboard ownership 和 drag session（优先评估复用 `usePointerDrag`）。
7. Task G：Merge canonical 对齐与 parity 测试。
8. Task H：更新规范、定向测试与 code-change-verification。

每一步先写/更新测试，再修改实现；若发现必须扩展到 P2 session command 或 click 型 pointer 命令，停止并单独评估，不顺手扩大范围。

失败处理：任一步定向测试失败时停在当前 Task，保留最小复现和命令输出，修复后重跑该 Task 及其直接依赖测试；若 pointer capture 在目标浏览器不可用，不回退为静默 window 双路径，先记录目标环境证据并重新评估 lifecycle 设计。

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
