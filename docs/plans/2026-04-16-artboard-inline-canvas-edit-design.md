# Artboard Inline Canvas Edit Design

> 日期：2026-04-16  
> 状态：Draft v1  
> 计划置信度：0.93（高）  
> 相关实现入口：`src/App.tsx`、`src/stores/artboard.ts`、`src/artboard/storeCanvasNavigation.ts`、`src/artboard/projectBridge.ts`、`src/components/Artboard/ArtboardWorkspace.tsx`、`src/components/Canvas/index.tsx`、`src/commands/runtime.ts`

---

## 1. 一句话结论

这次不是给 `artboard -> canvas` 再补几条小交互，而是要把它从“切到另一个单画布场景”改成“在同一个 artboard scene 中切换编辑权限”。

用户要看到的不是：

1. 选中 canvas
2. 按 `Enter`
3. 视口跳变
4. 其他 canvas 消失
5. 进入一个新的单画布页面

用户要看到的是：

1. 仍然停留在原来的 artboard viewport
2. 当前单选 canvas 变成 live editable
3. 其他 canvas 继续可见但不可编辑
4. 出现 canvas 的 toolbar / tools / layers UI
5. 退出后 viewport 不跳回、不重排、不缩放

这本质上是一次 **scene ownership、camera ownership、input ownership** 的重构，而不是单纯的快捷键修补。

---

## 2. 需求冻结

本轮冻结后的需求如下：

1. `artboard` 中支持 `Space + drag` 平移 viewport。
2. 这条 `Space` pan 不依赖选中 canvas，本质上等同于现有右键 pan，只是补一个和 canvas 编辑态一致的入口。
3. `artboard` 中只有“单选一个 canvas”时，`Enter` 才进入该 canvas 编辑态。
4. 从 `artboard` 进入编辑时，active canvas 在 viewport 中的显示大小与位置必须保持不变，禁止自动放大、fit、center。
5. 进入编辑后，其他 canvas 继续显示，但全部“仅可见、不可编辑、不可点击”。
6. 进入编辑后，必须先通过现有的 `Return to Artboard` 按钮退出，退出前不能改选别的 canvas。
7. 退出编辑时，viewport 保持当前缩放与位置，不允许跳回进入前状态。

---

## 3. 第一性原理

### 3.1 Scene 不应该因为编辑权限变化而切换

用户看到的是一个包含多个 canvas 的 artboard scene。  
“当前在编辑哪个 canvas”只是 scene 内的权限切换，不应该被实现成 scene replacement。

如果 scene 没变，就不应该：

1. 隐藏其他 canvas
2. 重置 camera
3. 自动改 active canvas 的屏幕占比

### 3.2 Camera 必须有单一真源

只要用户要求“进入前看到多大，进入后继续多大”，就说明 camera 不能在 enter/return 时切换所有权。

因此在 artboard 相关流程里，真正的 camera 真源必须是 **artboard viewport**，而不是 standalone canvas viewport。

### 3.3 Visibility 与 Editability 是两个正交维度

“其他 canvas 仍然可见”不等于“其他 canvas 仍然可交互”。  
这两个维度必须拆开：

1. visibility：继续渲染
2. hit testing：关闭
3. editing target：仅 active canvas

### 3.4 Input ownership 必须始终唯一

进入 inline edit 后，用户仍可：

1. 画 active canvas
2. `Space` pan viewport
3. 右键 pan viewport
4. 用 canvas UI 进行工具切换 / 图层操作 / 返回

但同一时刻不能既“编辑 active canvas”又“选中/拖动别的 canvas item”。

结论：

1. artboard browse affordance 必须冻结
2. 非 active item hit-test 必须关闭
3. viewport navigation 继续保留

### 3.5 不要发明隐式回退路径

用户要求的是“原地编辑”。  
因此 artboard 进入编辑时，不应静默回退到旧的“切到 standalone canvas-edit”路径。

如果 inline edit projection / hydration 失败，应该显式报错并保持在 artboard，而不是偷偷切回旧行为。

---

## 4. 当前实现的根因

### 4.1 顶层是 `appMode` 二选一渲染

当前 `src/App.tsx` 的主装配是：

1. `appMode === 'artboard-browse'` 时渲染 `ArtboardWorkspace`
2. `appMode === 'canvas-edit'` 时渲染 canvas toolbar / left toolbar / right panel / `AppCanvasWorkspace`

这意味着一旦进入 canvas 编辑，artboard 会被卸掉，其他 canvas 必然消失。

### 4.2 进入 canvas 会触发单画布 viewport 居中

当前 `enterSelectedCanvasAction()` 最终会走：

1. `activateLinkedCanvasEntry(...)`
2. `mountCanvasEntryShell(...)`
3. `mountCanvasLoadingShellIntoDocument(...)`
4. `requestCenterOnNextLayout(...)`

随后 `mountProjectShellIntoDocument(...)` 也默认会再次请求 center。  
这就是现在 enter 后 active canvas 被放大/重排的直接原因。

### 4.3 `linkedSession.viewport` 当前是“进入时快照”，不是“当前 camera”

当前 `linkedSession` 记录的是 enter 时的 board viewport，`returnToBoardAction()` 又会在 return 时把 `currentBoard.viewport` 重置为这个快照。  
这和本次需求直接冲突，因为 inline edit 期间用户仍会继续 pan / zoom。

如果继续复用这套 return 语义，退出编辑时一定会跳回进入前 viewport。

### 4.4 artboard 与 canvas 现在是两套 viewport 体系

当前存在两套独立坐标系：

1. `currentBoard.viewport`：artboard world camera
2. `useViewportStore`：standalone canvas camera

现状中它们只在“进入前记录一下、返回时恢复一下”层面弱耦合，没有真正的投影桥接。  
所以现在的 enter/return 本质上仍然是“场景切换”，而不是“同场景编辑”。

---

## 5. 方案对比

### 方案 A：维持旧 `canvas-edit`，只把 viewport 设成和 artboard 一样

做法：进入时不再 center，而是把 standalone canvas viewport 手动设置成 active item 当前在屏幕上的大小与位置。

优点：

1. 改动最小
2. 可以较快解决“进入后自动放大”

致命问题：

1. `App.tsx` 仍会卸掉 artboard，其他 canvas 仍然消失
2. 退出仍然是模式切换，不是原地编辑
3. 非 active canvas 不可见这个问题无法满足
4. 后续 `Space` pan、return 语义、hit-test lock 仍然会继续分叉

结论：不选。

### 方案 B：在 artboard 内增加 `inline edit` 子模式，artboard viewport 作为唯一 camera

做法：保留 artboard scene，不再卸掉 `ArtboardWorkspace`；进入编辑后在 artboard 上方投射 live canvas，并把 canvas UI 接回来，但 navigation 仍以 artboard viewport 为准。

优点：

1. 完全符合用户心智模型
2. 进入/退出天然无视角跳变
3. 其他 canvas 可继续显示
4. hit-test / visibility / editing target 可清晰拆层

成本：

1. 需要增加新的状态层与投影桥接
2. 需要改 `App.tsx` 顶层装配
3. 需要让 canvas 在 inline 模式下接受外部 presentation 约束

结论：推荐。

### 方案 C：把所有 artboard item 都升级成 live canvas node

做法：不再使用 preview item，而是让 artboard 中所有 canvas 都成为真正的 live render surface。

优点：

1. 长期最统一
2. 后续支持多 live canvas、局部多开会更顺

问题：

1. 超出当前需求
2. 对 GPU、内存、生命周期、历史系统的冲击过大
3. 不符合“最小充分修改”

结论：本期不做。

---

## 6. 推荐方案

本期采用 **方案 B：artboard inline canvas edit**。

### 6.1 概念模型

产品语义上不再是两个顶层页面：

1. `artboard browse`
2. `standalone canvas edit`

而是三个运行态：

1. `standalone-canvas-edit`：普通单文档绘画
2. `artboard-browse`：浏览 / 选中 / 编排
3. `artboard-inline-edit`：在同一个 artboard scene 内编辑某个 active canvas

### 6.2 实现映射

概念上最好拆成：

1. `workspaceKind = 'standalone-canvas' | 'artboard'`
2. `artboardMode = 'browse' | 'inline-edit'`

但为了兼容当前代码，第一步可以直接把 `AppMode` 扩成：

1. `canvas-edit`
2. `artboard-browse`
3. `artboard-inline-edit`

这是实现层的折中，不改变上面的产品语义。

---

## 7. 目标交互契约

### 7.1 Browse 模式

1. 左键单击 item：单选 canvas
2. 双击 item：进入 inline edit
3. `Enter`：仅在单选一个 canvas 时进入 inline edit
4. 右键拖拽：pan viewport
5. `Space + drag`：pan viewport，行为与右键 pan 一致
6. 滚轮 / 现有 zoom 逻辑：继续作用于 artboard viewport

### 7.2 Inline Edit 模式

1. active canvas 保持原屏幕大小与位置，不自动 fit / center / zoom
2. 非 active canvas 继续显示
3. 非 active canvas 不可 hover、不可 click、不可 drag、不可 scale、不可 enter
4. artboard 的选中框、缩放 handle、snap guide、browse affordance 全部关闭
5. canvas toolbar / tools / layers / 右侧编辑 UI 出现
6. `Return to Artboard` 按钮仍是唯一退出入口
7. `Space + drag` 与右键 pan 继续作用于整个 artboard viewport

### 7.3 Return 行为

1. return 不修改当前 board viewport
2. return 后恢复到 `artboard-browse`
3. active item 仍保持选中
4. 其他 item 重新变为可交互

---

## 8. 核心状态模型

### 8.1 新状态

建议新增或显式冻结以下状态：

1. `appMode: 'canvas-edit' | 'artboard-browse' | 'artboard-inline-edit'`
2. `selectedItemId: string | null` 继续表示 browse 选中项
3. `linkedSession: ArtboardLinkedSessionState | null` 继续表示当前 active managed canvas 会话
4. `inlineEditItemId: string | null` 语义上可由 `appMode === 'artboard-inline-edit' && linkedSession?.itemId` 推导，也可显式持有

### 8.2 重要约束

在 `artboard-inline-edit` 中：

1. `currentBoard.viewport` 是 canonical camera
2. `linkedSession.viewport` 不能再被当成 return 时的恢复目标
3. item transform 在 inline edit 期间冻结，不允许移动/缩放 active item
4. browse selection 行为冻结，不允许切换 selected item

### 8.3 `linkedSession` 语义调整

当前 `linkedSession.viewport` 是“进入时 board viewport 快照”。  
本期要把它改成两种语义之一：

1. 要么仅用于 crash-recovery resume，不再作为 return restore source
2. 要么在 inline edit 期间持续同步为最新 board viewport

推荐做法：

1. `currentBoard.viewport` 始终作为当前 camera 真源
2. `linkedSession.viewport` 仅作为持久化 resume 信息镜像，同步更新即可
3. `returnToBoardAction()` 退出时禁止用旧快照回写 board viewport

---

## 9. 渲染架构

### 9.1 顶层装配原则

`App.tsx` 需要从“二选一页面切换”改成“同 scene 叠层渲染”。

目标装配：

1. `artboard-browse`：只渲染 `ArtboardWorkspace`
2. `artboard-inline-edit`：渲染 `ArtboardWorkspace` + `AppCanvasWorkspace` overlay + canvas tool UI
3. `canvas-edit`：维持现有 standalone canvas 结构

### 9.2 scene layer 分层

建议分成四层：

1. `ArtboardBaseLayer`：board 背景、grid、非 active item preview
2. `ArtboardActiveItemPlaceholderLayer`：active item 原 preview 可隐藏或降透明，避免 live canvas 双影
3. `InlineCanvasLiveLayer`：真实 live canvas 投射层
4. `InlineCanvasUiLayer`：toolbar / tools / layers / loading / return button

### 9.3 z-order 规则

inline edit 期间，active canvas 的 live layer 固定提升到最上层显示。  
这是 presentation 层行为，不改变 board item 的持久化顺序。

原因：

1. 如果保留原 z-order，active item 可能被其他 preview 挡住
2. 被挡住时无法稳定绘制与命中

---

## 10. Viewport / Projection 契约

### 10.1 Artboard world 到 screen 的现有公式

对 item 而言，当前投影关系可表示为：

1. `screenLeft = board.offsetX + board.scale * item.transform.x`
2. `screenTop = board.offsetY + board.scale * item.transform.y`
3. `screenWidth = item.documentSize.width * item.transform.scale * board.scale`
4. `screenHeight = item.documentSize.height * item.transform.scale * board.scale`

### 10.2 Standalone canvas 的现有显示公式

当前 `Canvas` 的 CSS 显示尺度由：

1. `displayScale = viewport.scale / devicePixelRatio`
2. `screenLeft = viewport.offsetX`
3. `screenTop = viewport.offsetY`
4. `screenWidth = document.width * displayScale`
5. `screenHeight = document.height * displayScale`

### 10.3 Inline edit 的桥接公式

要让 live canvas 与 active item 当前屏幕显示完全重合，必须满足：

1. `canvasViewport.offsetX = board.offsetX + board.scale * item.transform.x`
2. `canvasViewport.offsetY = board.offsetY + board.scale * item.transform.y`
3. `canvasViewport.scale = board.scale * item.transform.scale * devicePixelRatio`

其中第 3 条的原因是：

1. canvas CSS 实际显示倍率 = `canvasViewport.scale / devicePixelRatio`
2. 目标显示倍率 = `board.scale * item.transform.scale`

### 10.4 关键结论

进入 inline edit 时 **不应该把 canvas viewport 当作独立可持久化 camera**。  
它应该是由 `board.viewport + active item transform + devicePixelRatio` 实时推导出的 presentation state。

因此：

1. inline edit 不写入 `useViewportStore` 的 durable intent
2. inline edit 的 canvas viewport 是 derived state
3. board viewport 变化时，live canvas projection 同步更新

---

## 11. 输入路由与快捷键契约

### 11.1 输入所有权

在 `artboard-inline-edit` 中，输入按三类分流：

1. `viewport navigation`：board viewport
2. `canvas edit`：active canvas document
3. `browse item interaction`：全部禁用

### 11.2 `Space` pan 规则

`Space` 不是 browse 专属，也不是 standalone canvas 专属，它是 viewport navigation modifier。  
因此在两种 artboard 模式中统一为：

1. `artboard-browse`：`Space + drag` pan board viewport
2. `artboard-inline-edit`：`Space + drag` 仍然 pan board viewport

并且它必须与现有右键 pan 完全等价：

1. 不依赖选中 item
2. 不改 selected item
3. 不触发 active item 编辑输入

### 11.3 `Enter` 规则

`Enter` 继续复用现有 `artboard.editSelected` command，但 guard 要明确为：

1. 仅 `artboard-browse` 可触发
2. 必须存在单选 `selectedItemId`
3. 目标 item 必须是 managed canvas

### 11.4 其它 item 禁点规则

进入 inline edit 后：

1. `ArtboardItemCard` 的 click / double click / drag / scale handler 全部失效
2. 非 active item 上方应有统一 hit-test shield
3. shield 允许 navigation 手势透传到 board viewport controller，但不允许 browse select

### 11.5 Shortcut context

当前 `commands/runtime.ts` 会基于 `appMode` 决定 `artboard` 还是 `tool` context。  
新增 `artboard-inline-edit` 后，不能把它继续当成纯 `artboard` context。

推荐：

1. `artboard-browse`：`['artboard', 'global']`
2. `artboard-inline-edit`：`['tool', 'global']`，同时允许 board navigation modifier 生效
3. 不在 inline edit 中暴露 browse command，如 `artboard.editSelected`

---

## 12. Enter / Return 详细流程

### 12.1 Enter 流程

1. 用户在 `artboard-browse` 单选一个 item
2. 用户双击或按 `Enter`
3. store 创建 `linkedSession`
4. `appMode` 切到 `artboard-inline-edit`
5. artboard scene 保持原样继续渲染
6. live canvas overlay 开始加载该 item 的 project shell / layer hydration
7. active item preview 被隐藏或降透明，避免双影
8. canvas UI 出现

### 12.2 Enter 绝对禁止的行为

1. 禁止卸载 `ArtboardWorkspace`
2. 禁止调用任何会导致 standalone canvas center/fit 的路径
3. 禁止修改 `currentBoard.viewport`
4. 禁止自动选中或 hover 其它 item

### 12.3 Return 流程

1. 用户点击 `Return to Artboard`
2. active canvas 按现有 linked-session 语义提交 snapshot / preview / source project
3. 期间 artboard viewport 保持当前值
4. 提交完成或进入可后台化阶段后，`appMode` 切回 `artboard-browse`
5. active item preview 刷新为最新结果
6. `selectedItemId` 保持为当前 item

### 12.4 Return 绝对禁止的行为

1. 禁止把 board viewport 恢复成 enter 时快照
2. 禁止 return 时重新 fit active item
3. 禁止 return 后立刻允许选中其它 item 之前出现可见跳变

---

## 13. 现有代码的最小必要改造点

### 13.1 `src/artboard/types.ts`

1. 扩展 `AppMode`
2. 冻结 inline edit 的状态语义
3. 明确 `linkedSession.viewport` 不再用于 return restore

### 13.2 `src/stores/artboard.ts` / `src/artboard/storeCanvasNavigation.ts`

1. `enterSelectedCanvas()` 改为进入 `artboard-inline-edit`
2. `returnToBoard()` 改为退出到 `artboard-browse`
3. 删除 return 时对 `linkedSession.viewport` 的强制回写
4. 在 inline edit 中允许 board viewport 持续更新

### 13.3 `src/artboard/projectBridge.ts`

1. 为 artboard inline enter 增加 `centerOnLoad: false`
2. 禁止 `mountCanvasLoadingShellIntoDocument()` / `mountProjectShellIntoDocument()` 在该模式下请求 center

### 13.4 `src/App.tsx`

1. 增加 `artboard-inline-edit` 分支
2. 在该分支下同时渲染 `ArtboardWorkspace` 与 `AppCanvasWorkspace`
3. toolbar / left toolbar / right panel 在 inline edit 中按 canvas UI 继续显示

### 13.5 `src/components/Artboard/ArtboardWorkspace.tsx`

1. 增加 `Space` pan 键盘状态
2. 在 inline edit 中关闭 browse hit-test
3. active item preview 改为 placeholder / hidden
4. right-button pan 与 `Space` pan 统一收口到同一导航控制器

### 13.6 `src/components/Canvas/index.tsx` / `CanvasSurface.tsx`

1. 支持 `presentationMode = 'standalone' | 'artboard-inline'`
2. inline 模式下从外部接收 derived viewport projection
3. inline 模式下隐藏全屏背景感强的元素，如 checkerboard / standalone shadow（按需）
4. inline 模式下 pointer routing 对接 board navigation modifier

### 13.7 `src/commands/runtime.ts`

1. 为 `artboard-inline-edit` 提供正确 command context
2. 避免 browse command 与 canvas command 冲突

---

## 14. 非功能约束

### 14.1 性能

inline edit 不能引入新的场景级重挂载。  
进入编辑时允许的重活只有：

1. canvas shell mount
2. project hydrate
3. projection derived state 更新

不允许：

1. 整个 artboard scene unmount/remount
2. enter/return 时反复重置 board viewport

### 14.2 一致性

同一条规则必须在 enter 和 return 两端对称成立：

1. enter 不跳变
2. return 也不跳变

### 14.3 无隐藏 fallback

artboard inline enter 失败时：

1. 保持在 artboard
2. 给出错误提示
3. 不自动切到旧 `canvas-edit`

---

## 15. 测试与验收

### 15.1 状态机测试

至少新增以下单测：

1. `enterSelectedCanvas()` 在 artboard 下进入 `artboard-inline-edit`，不再切到 standalone `canvas-edit`
2. `returnToBoard()` 退出后不覆盖当前 board viewport
3. inline edit 期间 board viewport 更新时，`linkedSession` 不导致 return jump-back

### 15.2 交互测试

至少覆盖：

1. `artboard-browse` 下 `Space + drag` 可 pan，且不需要选中 item
2. `artboard-browse` 下单选 item 后 `Enter` 可进入 inline edit
3. inline edit 期间非 active item 不可点击、不可拖动、不可双击
4. inline edit 期间 `Space + drag` 继续 pan board viewport
5. return 后 active item 仍选中，viewport 不变

### 15.3 视觉回归测试

至少覆盖：

1. enter 前后的 active item 屏幕矩形一致
2. return 前后的 viewport scale / offset 一致
3. 其他 canvas 在 inline edit 期间仍存在于 DOM 与视觉输出中

### 15.4 用户可见验收标准

以下条件全部满足，才算这轮设计落地成功：

1. 从 artboard 进入编辑时，active canvas 没有“突然放大一下”的感觉
2. 进入编辑后，用户仍能看到其他 canvas 的上下文
3. 进入编辑后，用户无法误点其它 canvas 改变目标
4. `Space` pan 在 browse 与 inline edit 中手感一致
5. return 后没有 camera jump-back

---

## 16. 风险与边界

### 风险 1：当前 canvas 工具默认假设自己拥有 viewport

这是本次实现最大风险。  
尤其是：

1. `useViewportStore`
2. wheel zoom
3. space pan
4. selection overlay / transform overlay

缓解策略：

1. 先把 inline edit 定义为“board camera canonical、canvas viewport derived”
2. 再逐个检查工具是否错误写入 standalone viewport state

### 风险 2：return 流程当前依赖 `linkedSession.viewport`

如果只改 enter、不改 return，退出一定回跳。  
因此这不是可延期项，必须和 inline edit 一起改。

### 风险 3：startup resume 语义

当前 startup 有 `linkedSession => canvas-edit` 的恢复逻辑。  
引入 `artboard-inline-edit` 后，需要同步评估：

1. 是否恢复到 inline edit
2. 是否先恢复到 artboard-browse

本期建议：

1. 若存在 artboard linked session，则恢复到 `artboard-inline-edit`
2. 但前提是 board shell 与 active item 均可恢复

---

## 17. 实施顺序建议

建议按以下顺序落地，避免改一半时行为撕裂：

1. 先改状态模型与 `returnToBoard()`，去掉 viewport jump-back 根源。
2. 再改 `App.tsx` 顶层装配，让 artboard 与 inline canvas 能共存。
3. 再加 projection bridge，确保 enter 不 center、不放大。
4. 再加 `Space` pan 与 non-active hit-test shield。
5. 最后做 toolbar/context/测试收口。

---

## 18. 最终决策

本轮的产品与技术决策冻结为：

1. `artboard -> canvas` 不再视为页面跳转，而是 artboard scene 内的 inline edit。
2. `artboard viewport` 是 artboard 相关流程中的唯一 camera 真源。
3. active canvas 的 live 显示通过 projection bridge 对齐到当前 item 的屏幕矩形。
4. 其他 canvas 保持可见但完全不可交互。
5. `Return to Artboard` 退出时禁止恢复旧 viewport 快照。

这套约束一旦接受，后续实现就不应该再回到“切 standalone scene + 恢复旧 viewport”的旧路径。