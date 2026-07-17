# Click / Click Drag 快捷键手势系统实施计划

> 状态：待实施，可直接 handoff
> 日期：2026-07-17
> 基线：`b3e03a6` 之后的当前工作树；实施前必须重新检查 `git status` 并保留无关改动
> 范围：统一快捷键数据模型、Pointer Click / Click Drag 分流、全局阈值、Canvas 与 Artboard 现有可改绑拖拽迁移
> 依据：`docs/standards/unified-shortcuts.md`、`docs/standards/pointer-drag-session-model.md`、`docs/ui-guidelines.md`

## 0. Handoff 速览

### 0.1 一句话目标

把 Blender 风格的 `Click` 与 `Click Drag` 变成快捷键 binding 的显式事件类型；同一鼠标组合可分别绑定 Click 和 Click Drag 命令，并由统一的 `30px` 屏幕距离阈值消歧。

### 0.2 用户已锁定的产品要求

1. 默认全局 `Click Drag Threshold` 为 `30px`。
2. 阈值使用屏幕 CSS px，不随画布缩放变化；从 pointerdown 点到当前位置计算二维直线距离。
3. `distance <= threshold` 仍是 Click 候选；`distance > threshold` 才进入 Click Drag。
4. Click 在 pointerup 执行；Click Drag 在首次超过阈值时启动，之后 Click 永久作废。
5. 触发后的位移、灵敏度、起点和更新算法保持各操作当前实现，不做死区扣除、补偿或“手感优化”。
6. 快捷键 UI 必须能明确配置 `Click` 或 `Click Drag`，不能继续按 commandId 或局部代码隐式推断。
7. 用户可把其他 registry command 绑定为 Click Drag；一次性命令在越过阈值时执行一次，连续拖拽命令走已注册的 drag adapter。
8. 阈值仅影响快捷键系统拥有的 Click / Click Drag 手势；图层拖动、滑块、面板移动、套索等不可改绑的局部拖拽完全不受影响。
9. 鼠标与映射为相同 Pointer button 的数位笔按钮共用该阈值；本次不增加按设备分别配置。

### 0.3 当前行为必须迁移而非重做

| 当前行为 | 新 binding | 行为保持点 |
| --- | --- | --- |
| 画布右键单击打开当前工具的快捷/上下文面板 | `MouseRight · Click` → `canvas.contextMenu` | 仍在 pointerup 位置打开当前对应面板 |
| `Shift+右键` 打开颜色快捷面板 | `Shift+MouseRight · Click` → `color.openQuickPicker` | 仍优先于普通右键菜单 |
| 画笔/橡皮右拖调大小与不透明度 | `MouseRight · Click Drag` → 新命令 `brush.adjustParameters` | `deltaX/deltaY` 仍以原始 pointerdown 为基准，公式不变 |
| 天空球右拖旋转 | `MouseRight · Click Drag` → `view.skysphereOrbit` | 仍沿用当前逐 move 增量旋转，不改为完整 down delta |
| Artboard 可改绑平移/缩放 | 现有鼠标组合改为显式 `Click Drag` | 仍复用 `artboardDragSession` 的 pan/zoom 实现 |

### 0.4 完成定义

- binding、持久化、冲突检测和设置页均能区分 Click 与 Click Drag；
- 默认阈值为 30px，可在快捷键页即时修改、持久化、导入导出和重置；
- Canvas 右键与 Artboard 可改绑拖拽均经过同一个 pointer shortcut gesture module；
- 任意一次性 command 可被配置为 Click Drag 并且越阈值只执行一次；
- 所有连续拖拽 adapter 的 begin/move/end/cancel 生命周期有测试；
- 未绑定的 pointer 输入和所有非快捷键局部拖拽行为不变；
- `code-change-verification` 要求的最高必要 profile 通过，且更新 `docs/standards/unified-shortcuts.md`。

## 1. 当前实现审计

### 1.1 Binding 与持久化

- `src/shortcuts/binding.ts` 当前只把 chord 规范化为字符串，如 `Shift+MouseRight`，没有 pointer gesture 类型。
- `src/shortcuts/schema.ts` 的 V1 为 `Record<commandId, string[]>`，无法让同一 chord 的 Click 与 Click Drag 并存。
- `src/shortcuts/conflict.ts`、`mergeBindings.ts` 和 `store.ts` 都以 chord 字符串作为唯一冲突键。
- `src/components/SettingsPanel/ShortcutKeysSettings.tsx` 能录制左右鼠标键，但不能选择 Click / Click Drag。
- `src/shortcuts/persistence.ts` 在桌面端写 `shortcuts.json`；导入、导出和 reset 全部围绕同一文件。

### 1.2 Pointer runtime

- `src/commands/runtime.ts::dispatchShortcutPointerEvent` 只在 pointerdown resolve 一个 commandId，适用于“按下即拥有”的拖拽授权，但不能同时保留 Click 和 Click Drag 候选。
- `src/components/Canvas/canvasUi/pointerGestureSession.ts` 以硬编码 `RIGHT_POINTER_DRAG_THRESHOLD_PX = 10` 在 pointerup 前分流右键。
- 该文件把 `color.openQuickPicker`、`canvas.contextMenu` 作为 unified dispatcher 的例外；画笔参数调整不是 registry command。
- `src/components/Artboard/ArtboardWorkspace.tsx` 已通过统一 binding resolve pan/zoom，但 drag session 在 pointerdown 直接开始，没有 Click Drag 事件类型。

### 1.3 现有命令与上下文冲突

- `canvas.contextMenu`、`view.skysphereOrbit` 当前是 `visibility: 'dev'` 且无默认 binding。
- `color.openQuickPicker` 已是用户可见命令，Windows 默认 `Shift+MouseRight`。
- `artboard.panViewport` / `artboard.zoomViewport` 已是用户可见的 resolve-only drag 命令。
- 画笔调整与天空球旋转都希望默认 `MouseRight · Click Drag`，但当前二者同属 `tool` context；若直接注册会被冲突检测视为冲突。

## 2. 设计决策

### 2.1 Binding 使用显式结构，不把事件类型藏进展示字符串

升级 `shortcuts.json` 到 V2，内存和文件均使用可辨别的 binding：

```ts
type ShortcutBinding =
  | { kind: 'keyboard'; chord: string }
  | { kind: 'pointer'; chord: string; gesture: 'click' | 'clickDrag' };
```

示例文件：

```json
{
  "version": 2,
  "updatedAt": "...",
  "settings": {
    "clickDragThresholdPx": 30
  },
  "bindings": {
    "canvas.contextMenu": [
      { "kind": "pointer", "chord": "MouseRight", "gesture": "click" }
    ],
    "brush.adjustParameters": [
      { "kind": "pointer", "chord": "MouseRight", "gesture": "clickDrag" }
    ],
    "file.save": [
      { "kind": "keyboard", "chord": "Ctrl+S" }
    ]
  }
}
```

约束：

- `gesture` 是 binding 属性，不是 command 属性；同一 command 可同时有键盘、Click 和 Click Drag bindings。
- 内部查表键必须包含 kind 与 gesture，例如 `pointer:clickDrag:MouseRight`；展示文本不作为身份键。
- keyboard binding 不出现 gesture 选择。
- 同一 chord 的 Click 与 Click Drag 不冲突；相同 chord + 相同 gesture + 重叠 command context 才冲突。

### 2.2 V1 迁移必须无损且不在启动时回写

`parseShortcutsFile` 同时接受 V1 和 V2，V1 在内存中迁移：

1. keyboard string → `{ kind: 'keyboard', chord }`；
2. pointer string 默认迁移为 `click`；
3. 旧系统中已知的 drag command（至少 `artboard.panViewport`、`artboard.zoomViewport`）无论自定义成何种 pointer chord，迁移为 `clickDrag`；
4. `color.openQuickPicker` 迁移为 `click`；
5. 旧文件中 `canvas.contextMenu` / `view.skysphereOrbit` 的空数组来自 dev command 导出，不得阻止新用户默认 binding 注入；对这两个 id 做一次性 V1 缺省迁移；
6. `brush.adjustParameters` 是新 command，按缺失 command 合并默认值；
7. 若 `view.skysphereOrbit` 的 V1 空数组确实代表用户主动清空，文件没有元数据可与旧 dev 占位区分；迁移只能优先恢复新功能默认值，并输出一次 warning 说明该兼容取舍；
8. 启动读取 V1 后只保留内存迁移结果，不自动覆写文件；用户保存、改绑、导入或导出时才产生 V2。

不要尝试从鼠标移动轨迹推断旧 binding 类型；V1 文件没有此信息，迁移表必须显式、可测、可删除。

### 2.3 阈值属于快捷键配置

- 存储在 `shortcuts.json.settings.clickDragThresholdPx`，不放进 `general settings`，保证快捷键导入导出携带完整手势设置。
- 默认 `30`，UI 范围建议 `0..100`，步长 `1px`。
- 无效、非有限或缺失值在配置读取边界回退为 30 并输出 warning；超范围值 clamp 后输出 warning。
- 修改即时写入 shortcut store 并持久化；Reset All 同时恢复 30，单命令 Reset 不改阈值。
- Web runtime 沿用现有 shortcut persistence 能力边界；本任务不额外发明第二份 localStorage 配置。

### 2.4 Pointer gesture module 是唯一 Click / Click Drag seam

新增一个与 React surface 解耦、可纯测的 module（建议 `src/shortcuts/pointerGestureSession.ts`），其小 interface 至少表达：

```ts
begin(pointerDown, resolutions, thresholdPx)
move(pointerMove)
end(pointerUp)
cancel(reason)
```

职责：

1. pointerdown 同时锁定该 chord 在当前 context 下的 Click 与 Click Drag resolution；
2. session 从 pointerdown 起拥有该 pointer，后续不因修饰键或 context 变化换 command；
3. 使用 pointerdown 到当前点的 `Math.hypot(dx, dy)` 判阈值；
4. 首次 `distance > threshold` 时仅激活一次 Click Drag，并取消 Click；
5. 未越阈值的 pointerup 仅执行 Click；
6. pointercancel、意外 lostpointercapture、blur 不执行 Click，并 cancel 已启动 drag；
7. pointerleave 不结束 session；第二个 pointer 不接管活跃 session；
8. 若只有 Click binding，越阈值后本次无操作；若只有 Click Drag binding，阈值内 pointerup 无操作；
9. 不合成或重放底层 tool pointer 事件。

`src/commands/runtime.ts` 提供 resolve/execute interface，调用方不直接查 `commandIdsByBinding`：

- `resolvePointerShortcutGestures(pointerdown)` 一次返回 Click 与 Click Drag 的 opaque resolution；
- `executeResolvedPointerShortcut(resolution, activationEvent)` 执行已在 pointerdown 通过 context/when gate 的一次性命令；
- 不在 pointermove/up 重新 resolve，避免 ownership 漂移。

### 2.5 一次性 command 与连续拖拽 command 共用 binding 模型

Click Drag 默认行为：越阈值时执行 command 一次。这样所有普通 registry command 都可以被用户配置为 Click Drag。

需要持续更新的命令通过小型 adapter seam 接入：

```ts
interface PointerClickDragAdapter {
  begin(downEvent, activationEvent): boolean;
  move(event): void;
  end(event): void;
  cancel(reason): void;
}
```

- adapter 按 commandId 注册并返回 cleanup；挂载态能力由 Canvas/Artboard 各自注册，卸载必须清除。
- 找到 adapter 时由 session 驱动完整 lifecycle；找不到 adapter 时走一次性执行。
- adapter `begin` 返回 false 表示当前 surface 无法接管，本次 gesture 结束且不得回退成 Click。
- adapter 内部继续调用现有 brush、orbit、Artboard session 实现；不要把具体 store、React ref 或 viewport 状态塞进 shortcut store。
- adapter 抛错时先清理 pointer ownership，再补充 commandId/phase 上下文并 rethrow；不得吞异常或 silent fallback。

### 2.6 Pointer shortcut ownership

- interactive surface 只在 `resolvePointerShortcutGestures` 至少命中一个候选时 `preventDefault`、停止下层输入并建立 capture。
- 未命中时完全放行，Canvas 画笔、Artboard item move 等原路径照常运行。
- 一旦命中 Click 或 Click Drag，shortcut session 从 pointerdown 起拥有输入；底层绘画/选择/移动不并行，也不在 pointerup 后重放。
- 这是用户显式把鼠标 chord 绑定给快捷键后的可预期代价，需在 UI 描述中说明。

### 2.7 Canvas context 拆分解决同键 drag 的合法复用

为天空球增加更具体且互斥的 command context（命名可用 `skysphere`，实施时保持词义明确）：

- 普通 2D Canvas：active contexts 为 `tool, global`；
- 天空球球面模式：active contexts 为 `skysphere, global`，不同时激活 `tool`；
- `view.skysphereOrbit` 使用 `skysphere`；
- `brush.adjustParameters` 使用 `tool`，并以现有 brush/eraser gate 限制；
- 两个 definitions 的 contexts 不相交，因此可合法共享 `MouseRight · Click Drag`；天空球模式只有 orbit 是候选。

冲突检测继续按 definition context 交集判断；不要增加“看到两个 when 似乎互斥就不冲突”的不可靠静态推断。实施前需审计天空球球面模式是否仍需其他 `tool` context 命令；若需要，改为引入互斥的 `canvas2d` 与 `skysphere` contexts，而不是重新叠加 `tool`。

## 3. 实施任务

### Task A：先锁定旧行为与 V2 类型

涉及：

- `src/shortcuts/binding.ts`
- 新增/更新 binding、schema 测试

步骤：

1. 为 `ShortcutBinding`、`PointerGestureType`、规范化、稳定 lookup key 和 display formatter 建立纯函数测试。
2. 锁定 `distance === threshold` 仍是 Click，`distance > threshold` 才是 Click Drag。
3. 锁定当前 brush 完整 down delta 与 orbit 逐 move delta，防止迁移时无意改变触发后位移。

### Task B：升级 schema、持久化与 store

涉及：

- `src/shortcuts/schema.ts`
- `src/shortcuts/persistence.ts`
- `src/shortcuts/store.ts`
- `src/commands/bindings/defaultBindings.ts`
- `src/shortcuts/mergeBindings.ts`
- 对应测试

步骤：

1. 实现 V2 parse/create 与 §2.2 的 V1 migration。
2. 将 default bindings、store state、labels、lookup map 改为结构化 binding。
3. 将 threshold 纳入 shortcut state、set/reset/import/export/persistence。
4. 保留现有“按 binding 粒度裁决”的合并契约，但 identity 改为稳定 lookup key。
5. 未知 command、非法 chord、非法 gesture 和重复 binding 输出可行动 diagnostics。

### Task C：让冲突检测理解 gesture

涉及：

- `src/shortcuts/conflict.ts`
- `src/shortcuts/mergeBindings.ts`
- `src/components/SettingsPanel/ShortcutKeysSettings.tsx` 的 live conflict

必须覆盖：

- `MouseRight · Click` 与 `MouseRight · Click Drag` 可并存；
- 相同 pointer gesture 在重叠 contexts 冲突；
- 相同 pointer gesture 在不相交 contexts 可并存；
- keyboard 与 pointer 不因展示字符串相似而冲突；
- V1 三方冲突裁决仍与对象枚举顺序无关。

### Task D：升级快捷键设置 UI

涉及：

- `src/components/SettingsPanel/ShortcutKeysSettings.tsx`
- `src/components/SettingsPanel/ShortcutKeysSettings.css`
- `src/components/SettingsPanel/ShortcutKeysSettings.test.tsx`
- `src/locales/en-US.json`
- `src/locales/zh-CN.json`

要求：

1. 页面顶部新增 `Click Drag Threshold` 设置，使用 slider + 可直接编辑数字，遵守 `docs/ui-guidelines.md`。
2. 鼠标 binding 新增明确的 `Click / Click Drag` selector；替换时默认沿用原类型，新增时默认 Click。
3. 用户通过 pointerdown 录制鼠标 chord，不要求真的拖动录制；事件类型由 selector 明确选择。
4. chip 显示 chord 与事件类型，如 `Mouse Right · Click Drag`；键盘 chip 不显示 gesture。
5. capture hint、threshold 描述、ownership 风险和事件类型均使用 i18n key。
6. Import/Export/Reset All 的状态反馈涵盖 threshold，但不增加额外确认流程。

### Task E：实现统一 pointer shortcut gesture session

涉及：

- 新文件 `src/shortcuts/pointerGestureSession.ts`（建议）
- `src/commands/runtime.ts`
- `src/commands/types.ts`
- runtime/session 测试

要求：

1. 一个 pointerdown 只 resolve 一次，并同时得到 Click/Click Drag 候选。
2. session 生命周期遵守 §2.4；不得新增长期 window pointer dispatcher。
3. surface 使用 pointer capture；blur 作为统一取消入口。
4. 连续 adapter 与一次性 fallback 通过同一 activation 路径。
5. session 测试使用纯事件数据，不依赖完整 Canvas 渲染。

### Task F：迁移 Canvas 右键行为

涉及：

- `src/commands/registry.ts`
- `src/components/Canvas/canvasUi/pointerGestureSession.ts`
- `src/components/Canvas/canvasUi/useCanvasUiInteractions.ts`
- 必要的 Canvas action bridge/adapter 文件
- `src/components/Canvas/__tests__/skyspherePointerGesture.test.ts`

步骤：

1. `canvas.contextMenu` 改为 user command，默认 `MouseRight · Click`；其 `run` 通过已挂载的 Canvas action 打开当前工具对应面板。
2. `color.openQuickPicker` 默认 binding 显式标记 Click。
3. 新增 user command `brush.adjustParameters`，默认 `MouseRight · Click Drag`，注册连续 adapter 并原样复用现有 size/opacity 公式。
4. `view.skysphereOrbit` 改为 user command，默认 `MouseRight · Click Drag`，使用更具体 context 与现有增量 orbit adapter。
5. 用统一 session 替换 `RIGHT_POINTER_DRAG_THRESHOLD_PX` 和 click-type legacy exception；删除不再成立的注释与旁路。
6. 普通未绑定左键必须继续进入现有 stroke/input ingress；补入口回归测试，不改 `UnifiedSessionRouterV3 + Gate` 主链。

### Task G：迁移 Artboard drag commands

涉及：

- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/artboardDragSession.ts`
- `src/components/Artboard/ArtboardWorkspace.test.tsx`
- `src/commands/registry.ts`

步骤：

1. 将 pan/zoom 默认 binding 标记为 Click Drag。
2. capture 阶段只在统一 resolver 命中时建立 shortcut ownership。
3. 越过当前配置的 threshold 后才调用现有 `startPan` / `startZoomDrag`，并把原始 down 坐标传给现有 session，再用当前 move 做第一次更新。
4. 保留现有 commit/rollback、pointer capture、blur 和 lostcapture 语义。
5. item move、right-button held pan、Space held pan 若仍不属于可改绑 command，则保持局部路径且不读取全局 threshold。

### Task H：规范、清理与最终验证

涉及：

- `docs/standards/unified-shortcuts.md`
- 相关测试与过期注释

步骤：

1. 删除 §6.3 的 click-type pointer 例外，写入新的 Click/Click Drag binding 与 session 契约。
2. 明确局部 UI drag 不读取 shortcut threshold。
3. 搜索并移除快捷键路径中的硬编码 Click Drag threshold 和重复 pointer 分流。
4. 对最终 diff 做一次 scope 审计；不顺手迁移套索、滑块、图层、面板等局部 drag。

## 4. 回归矩阵

### 4.1 数据与设置

- V1 纯键盘、颜色 Click、自定义 Artboard drag 正确迁移；
- V2 roundtrip 不丢 gesture 或 threshold；
- 默认 30、边界 0/100、非法值 warning + normalize；
- Reset All 恢复 30，Reset Single 不改变 threshold；
- Click 与 Click Drag 同 chord 可同时保存、导入和导出；
- 设置页替换 pointer binding 时保留原 gesture，新建默认 Click。

### 4.2 Gesture 状态机

- down→up、位移 0/29/30px：只执行 Click；
- 31px：只激活 Click Drag；
- 18x24 的二维距离恰好 30px：仍为 Click；
- 越阈值后回到起点：仍保持 Click Drag，不恢复 Click；
- Click Drag begin 一次、move 多次、pointerup end 一次；
- cancel/lostcapture/blur 调 cancel，不执行 Click；
- 第二 pointer 不抢占；pointerleave 不结束；
- 一次性 command 绑定 Click Drag 时只执行一次。

### 4.3 Canvas

- 右键微抖 30px 内仍可靠打开画笔快捷面板；
- 右拖 30px 内不改变 size/opacity，31px 后按当前完整 down delta 立即更新；
- `Shift+右键 Click` 仍只开颜色面板；
- 天空球 31px 后 orbit，首次和后续增量与当前实现一致；
- 改绑/清空上述 binding 后旧右键不再暗中触发；
- 未绑定 LMB 继续画笔输入；主动绑定 LMB Click/Click Drag 后由 shortcut session 独占。

### 4.4 Artboard 与非目标 drag

- pan/zoom 在阈值内不启动，越阈值后复用原始 down 起点；
- 卡片起点的 shortcut drag 仍优先于 item move；
- 清空 binding 后 item move 正常；
- slider、Settings 滚动条、FloatingPanel、图层拖动、套索测试不因 threshold 值变化而改变。

## 5. 验证顺序

实施涉及 `src/**`，必须使用 `code-change-verification` skill。建议顺序：

1. 逐 Task 运行对应 Vitest 文件；
2. 运行新增的 schema/store/runtime/session/Settings/Canvas/Artboard 测试集合；
3. 运行 `pnpm verify:quick` 做中途边界检查；
4. 完成后只运行一次所需最高层级：
   `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json`；
5. 若 standard profile 已涵盖 `check:all`，不要重复运行；
6. 记录命令、exit code、失败摘要和 artifacts/log 路径；测试进程结束后清理。

本计划文档本身是纯 docs 变更，提交前只需检查 Markdown diff、路径和 `git diff --check`，无需为计划提交运行 source 验证。

## 6. 失败处理与风险

1. **V1 误迁移**：迁移必须按 commandId 显式测试；不得用“所有 MouseLeft 都是 drag”之类启发式。
2. **右键默认丢失**：旧 V1 导出的 dev 空数组会遮蔽新默认，必须按 §2.2 特判。
3. **Canvas 输入回归**：只有 resolver 命中才抢占；未命中路径必须有入口测试证明仍进入原 handler。
4. **同键上下文冲突**：用更具体 context 和既有 priority 解决，不根据 `when` 函数做静态互斥猜测。
5. **adapter 泄漏**：注册返回 cleanup；StrictMode/HMR、surface 卸载与模式切换均要测试或审计。
6. **位移手感变化**：不要抽象成统一 delta 算法；session 只判阈值，各 adapter 保留自身当前计算。
7. **范围膨胀**：不把普通 UI drag、held Space/右键兼容 pan、套索等机械迁入；需要可改绑时另开任务。

## 7. 非目标

- 不修改 brush size/opacity 灵敏度、范围、曲线或触发后 delta。
- 不按鼠标、pen、touch 提供不同 threshold。
- 不把图层移动、滑块、面板 resize/move、滚动条、套索、selection handle 纳入该 threshold。
- 不重构原生 WinTab/MacNative/PointerEvent stroke ingress。
- 不新增全局 window pointer 旁路或恢复 legacy/hybrid shortcut routing。
- 不借此清理无关 command、UI 或现有 dirty worktree。

## 8. 开放问题

当前无阻塞性产品问题。实现阶段只允许在不改变上述语义的范围内决定命名和文件拆分；若发现必须改变以下任一项，应停止并重新向用户对齐：

- Click Drag 阈值比较规则；
- 触发后的 delta/灵敏度；
- 一次性 command 的 Click Drag 触发时机；
- 局部非快捷键 drag 是否纳入；
- V1 用户 binding 的兼容策略。

## 9. 建议 skills

- `codebase-design`：保持 pointer gesture module 与连续 adapter 的 interface 小而稳定，避免 Canvas/Artboard 细节泄漏进 shortcut store。
- `code-change-verification`：所有 `src/**` 改动完成前按项目规定生成确定性验证结果。
- `verification-before-completion`：在最终声称完成、commit 或 PR 前核对实际命令输出。
