# Artboard / Canvas Desktop-Web Parity Plan

> 日期：2026-04-14  
> 状态：Draft v2  
> 计划置信度：0.95（高）  
> 范围：聚焦 `artboard browse`、`artboard -> canvas-edit` 与 `canvas-edit -> artboard` 三条体验主链；目标是让桌面端与 Web 在交互语义上保持一致，并把所有可后台化的读写彻底移出主路径。

---

## 1. 一句话结论

现在的问题已经不只是 enter / return 慢，而是 **artboard browse 模式的高频交互热路径本身就写错了**。

最直接的证据是：

1. 在 artboard 中拖动一个 canvas 卡片这种极简单操作，也会明显卡顿。
2. 这说明当前实现把“每帧都要跑的瞬时交互状态”和“需要持久化的 board 状态”混在了一起。
3. 如果这个问题不先解决，后续只优化 enter / return，只能改善局部，不会让桌面端整体体感接近 Web。

因此更新后的优先级必须调整为：

1. **先修 browse-mode 的 move / scale / pan 热路径。**
2. **再修 enter 前台 persist barrier。**
3. **再修 return 前台 snapshot barrier。**
4. **最后收口 warm-path、预热与后端 I/O 后台化。**

---## 1.1 进度更新（2026-04-14）

当前落地状态：

1. `Phase 0`：**部分完成**。perf label 已补到 browse / enter / return 主链，但基线样本与 P50/P95 数据还未系统沉淀到文档。
2. `Phase 1`：**已完成**。browse-mode move / scale / pan 已改为 transient-first，pointer listeners 稳定注册，item card 已拆分并 memo。
3. `Phase 2`：**已完成**。enter 已移除前台 persist barrier，改为立即进入 canvas shell，board persist 后台化。
4. `Phase 3`：**已完成**。return 不再前台 `await buildCurrentProjectSnapshot()`；切回 artboard 后直接启动 background return commit，并保留当前活 Canvas 隐藏挂载直到 commit 结束。
5. `Phase 4`：**已完成**。桌面端已补 `lastOpenedItemId` 空闲预取、item hover/select 低优先级预取，以及 3 项 desktop managed snapshot LRU cache。
6. `Phase 5`：**已完成**。artboard idle 时会预加载 `LazyCanvas`，并在 browse 模式保持隐藏热 Canvas，以减少首次 enter 的模块加载与 loader 就绪抖动。
7. `Phase 6`：**已完成**。`save_project_v2 / load_project_v2 / save_sutu_board / load_sutu_board / load_sutu_canvas_snapshot` 已迁到 `spawn_blocking`。
8. `Phase 7`：**部分完成**。persist queue 与 `saving / retrying / unsynced` 语义已接通；关闭窗口时会等待 active return commit 冲完再退出。`unsynced item` 的显式关闭提示仍可继续增强，但主路径正确性已收口。

---

## 2. 现状分析

## 2.1 当前 browse-mode move path 本身就不适合高频交互

当前 `src/components/Artboard/ArtboardWorkspace.tsx` 的拖动链路有四个明确问题。

### 1. 每次 pointermove 都直接写 persisted board state

当前 move / scale 在 `pointermove` 里直接调用：

- `updateItemTransform(item.id, { x, y })`
- `updateItemTransform(item.id, { scale })`

而 `src/stores/artboard.ts` 中的 `updateItemTransform(...)` 会：

1. 构造新的 `currentBoard`
2. 替换整份 board object
3. 调 `scheduleAutosave(get, 'none')`

也就是说，**拖动中的每一帧都在触发 board store 写入和 autosave 计时器重置。**

这对一个高频手势来说是明显过重的。

### 2. `ArtboardWorkspace` 当前订阅粒度过大

`ArtboardWorkspace` 当前直接订阅：

1. `currentBoard`
2. `previewUrls`
3. `itemSyncStatuses`
4. 其他若干状态

由于 `currentBoard` 在拖动中每帧都被替换，整个 `ArtboardWorkspace` 会在每次 move tick 重新 render：

1. toolbar
2. grid
3. world transform
4. `board.items.map(...)` 下的所有 item
5. 每个 item 的 `<img src={previewUrl}>`

这意味着用户只是在拖一个 item，但 React 每帧都要重新走完整个 board 视图树。

### 3. 全局 pointer 监听在拖动过程中被反复重绑

`ArtboardWorkspace.tsx` 中注册 `window.addEventListener('pointermove', ...)` 的 `useEffect` 依赖了 `board`：

```ts
useEffect(() => {
  const handlePointerMove = (...) => { ... }
  const handlePointerUp = (...) => { ... }
  window.addEventListener('pointermove', handlePointerMove)
  window.addEventListener('pointerup', handlePointerUp)
  return () => { ... }
}, [board, setViewport, updateItemTransform, zoomViewport])
```

而拖动时 `board` 每帧都变，所以这个 effect 会在拖动中不断：

1. 卸载旧监听
2. 注册新监听

这不是“可能影响性能”，而是一个明确的热路径错误。

### 4. snap 计算与重渲染叠加后变成高开销

`collectMoveSnap(...)` 当前会在每次 move 时扫描所有 sibling items。单看这一步不一定致命，但和下面几件事叠加后就会放大：

1. 全 board store 写入
2. 全组件树重渲染
3. pointer listener 重绑
4. autosave timer 重置

因此当前拖动卡顿不是某一个点慢，而是整条链路在错误的层次上工作。

---

## 2.2 当前 browse-mode pan/zoom 也有同类问题

问题不只出现在 move-item。

### viewport 也在高频写 persisted state

`setViewport(...)` 当前在 `src/stores/artboard.ts` 中同样会：

1. 更新 `currentBoard.viewport`
2. 调 `scheduleAutosave(get, 'none')`

这意味着：

1. 鼠标拖动画板平移时，每帧都在写持久化语义状态
2. 滚轮缩放和平移都可能重复重置 autosave timer

这和 drag item 是同一类问题：

> **本该是 transient 的交互状态，却被直接塞进 durable state。**

---

## 2.3 当前 enter 链路：桌面端仍有前台 persist barrier

当前入口在 `src/artboard/storeCanvasNavigation.ts` 的 `enterSelectedCanvasAction()`。

桌面端点击 item 进入 canvas 时，流程不是立即切到 canvas shell，而是先进入：

1. `canvasEntryState = 'persisting-board'`
2. 若 runtime 为 `tauri`，先执行 `persistCurrentBoardState(...)`
3. 持久化成功后才创建 `linkedSession`
4. 再调用 `activateLinkedCanvasEntry(...)`

也就是说，**Web 点击后直接进入 shell + hydrate，而桌面端点击后先多了一次同步保存屏障。**

当前这一步的目的主要有两个：

1. 确保 temp board / dirty board / 新建 managed item 先落盘。
2. 确保后续 `sourcePath` / `.sutu` head 可读取。

但从当前代码看，这一步并不是 enter 可用性的硬前置：

1. `resolveProjectData()` 已经优先吃 `managedSnapshots[item.id]` 内存快照。
2. 对 `.sutu` 也已经支持按 item on-demand 读取 `loadManagedSnapshotFromSutuBoard(...)`。
3. 新建 canvas 时，`createCanvasFromBoard()` 已把 snapshot 放入 `managedSnapshots`，只是持久化被排进 autosave。

结论：

> **桌面端 enter 前的同步 persist 更多是“为了尽快 durable”，不是“为了能打开”。**

这正是可以后移到后台队列的步骤。

---

## 2.4 当前 return 链路：UI 切换前仍同步构建 snapshot

当前 `returnToBoardAction()` 在 `src/artboard/storeCanvasNavigation.ts` 中的逻辑是：

1. 若命中 zero-change fast-path，则直接切回 artboard
2. 否则先在 `canvas-edit` 下同步执行 `buildCurrentProjectSnapshot(...)`
3. snapshot 构建成功后，才把 `appMode` 切回 `artboard-browse`
4. 再启动 `startBackgroundReturnCommit(...)`

测试 `src/artboard/__tests__/storeCanvasNavigation.test.ts` 也明确锁定了这个行为：

1. 先 `snapshot:canvas-edit`
2. 再 `set:artboard-browse:building-snapshot`

这意味着即使后续已经有 background return commit，**最重的那段“导出当前文档快照”仍然放在前台。**

而 `buildCurrentProjectSnapshot()` 当前会做：

1. `prepareCanvasSnapshotIfNeeded()`
2. 对所有 raster layer 调 `getCanvasLayerImageBytes(...)`
3. 生成 thumbnail

这是完整的图层像素导出路径，不应该继续留在“用户刚点击返回”的主路径上。

---

## 2.5 当前桌面 warm-path 命中率仍弱于 Web

当前 `resolveProjectData()` 的优先级是：

1. 先读 `managedSnapshots[item.id]`
2. 若当前 board 是 `.sutu`，再读 `loadManagedSnapshotFromSutuBoard(boardPath, item.id)`
3. 若仍没有，再走 `loadProjectSnapshotFromDesktopPath(sourcePath)`

而 Web 打开 board 时，`loadWebBoardRuntime()` 会直接把 managed object 一并读入 `managedSnapshots`。这样 Web 进入 canvas 更容易命中内存 warm-path。

桌面端则不同：

1. `openBoardFromPath()` / `restoreOnStartup()` 默认使用 `loadDesktopBoardRuntimeShell()`
2. shell load 只加载 board + preview，不加载 managedSnapshots
3. 因此桌面端第一次进入某个 item，更容易落到 `.sutu` / ORA 磁盘读取路径

这本身没有错，因为 shell-first 是正确方向；但如果没有补充 **idle 预热 / 最近项预取 / recent LRU cache**，桌面端 warm-path 命中率天然会弱于 Web。

---

## 2.6 当前桌面后端 I/O 仍是同步实现包在 async command 外壳里

`src-tauri/src/commands/commands_brush_and_io.rs` 和 `src-tauri/src/commands/commands_workspace.rs` 当前虽然暴露的是 `async fn` command，但内部仍直接调用同步文件 I/O：

1. `save_project_v2()` 直接调用 `save_project_core(...)`
2. `load_project_v2()` 直接调用 `load_project_core(...)`
3. `save_sutu_board()` 直接调用 `save_sutu_board_impl(...)`
4. `load_sutu_board()` 直接调用 `load_sutu_board_impl(...)`

这不一定直接阻塞前端渲染线程，但它至少意味着：

1. 后台 I/O 没有明确的 blocking worker 边界
2. 后续难以统一调度 browse / enter / return / save / load 的优先级
3. 桌面端“后台化”目前更像前端不 await，而不是一整条后台队列

如果目标是“所有可后台的读写都后台化”，那么桌面端最终必须把这些重 I/O 明确搬到 `spawn_blocking` 或专用 worker 上。

---

## 2.7 当前桌面端已有一个正确样板：board shell + background preview hydrate

`src/artboard/storeDesktopShell.ts` 已经实现了一个方向正确的模式：

1. `loadDesktopBoardRuntimeShell()` 先快速 materialize board shell
2. 之后 `hydrateDesktopBoardPreviewsInBackground(...)` 再异步把 preview 补齐

这正是 browse / enter / return 都应该采用的模式：

1. 先让视图切换完成
2. 再把可见内容渐进补齐
3. 写盘失败只影响 sync 状态，不反向卡住 UI

---

## 3. 根因总结

综合来看，桌面端体验差距主要来自以下五点：

1. **browse-mode 把 transient interaction state 和 persisted board state 混在了一起。**
2. **enter 有前台 persist 屏障，Web 没有。**
3. **return 有前台 snapshot build 屏障，Web/desktop 统一都不该保留。**
4. **桌面端默认 shell load 不带 managed snapshot 预热，warm-path 命中率偏低。**
5. **桌面端后台 I/O 只是“前端不 await”，还不是完整的异步任务体系。**

因此问题不是“某个函数慢”，而是：

> **当前把高频交互、视图切换和 durable 持久化放在了同一层状态更新里。**

---

## 4. 目标

## 4.1 体验目标

本轮目标固定为以下用户感知结果：

1. 拖动 / 缩放 / 平移 artboard item 时，界面连续、稳定，不再出现明显卡住。
2. 点击 artboard item 后，界面立即进入 canvas shell。
3. 点击返回后，界面立即回到 artboard。
4. 后台读写失败时，只显示 `saving / retrying / unsynced` 状态，不回退 UI。
5. 桌面与 Web 使用同一套 browse / enter / return 语义，不再出现“Web 是壳先出、桌面是先等保存/先等导出”的分叉体验。

建议验收阈值：

1. `pointermove -> visible move`：P95 < 16ms（50 items），P95 < 24ms（200 items）
2. drag / pan 热路径中不得出现 autosave、SQLite、snapshot build、preview encode
3. `enter click -> canvas shell visible`：P95 < 80ms（warm），P95 < 150ms（cold）
4. `return click -> artboard visible`：P95 < 50ms
5. `return click -> preview refreshed`：P95 < 500ms（warm），P95 < 1200ms（cold）

---

## 4.2 架构目标

统一后的状态机必须满足：

1. browse-mode 高频交互只更新 transient state，不直接更新 durable state。
2. 前台切换只做 store state 变更和 shell mount。
3. snapshot build、preview 生成、SQLite/ORA 写入全部进入后台队列。
4. browse / enter / return / autosave / retry 共用一套任务调度语义。
5. 桌面仅在 adapter 层与 Web 不同，交互语义不再分叉。

---

## 4.3 范围边界

本方案默认以 **`.sutu` 作为桌面 artboard 主工作格式** 为前提。

本轮不把以下路径作为 parity 主目标：

1. `.sutuboard + sidecar .ora/.txt` 旧路径的进一步体验打磨
2. 为旧路径增加额外 fallback 分支
3. 让 ORA/PSD 重新承担热保存主链职责

如果仍需保留旧路径，只保留“可打开/可迁移”能力，不以它为体验基线。

---

## 5. 目标方案

## 5.1 统一原则：Transient-First, Shell-First, Commit-Later

更新后的方案只保留三条原则：

1. **Transient-First**：拖动、缩放、平移先更新局部瞬时状态，不写 durable board。
2. **Shell-First**：enter / return 先切视图壳层，再补数据。
3. **Commit-Later**：snapshot、preview、持久化、外部同步全部后移到后台。

前台职责：

1. 切 `appMode`
2. 记录 `linkedSession`
3. 更新 transient transform / transient viewport / guides
4. mount loading shell / background shell
5. 标记 item sync 状态

后台职责：

1. 读取 snapshot
2. hydrate layer images
3. 构建 return snapshot
4. 更新 preview
5. 写 `.sutu` head / preview / metadata
6. 必要时写外部格式

---

## 5.2 三层状态模型

建议把当前 artboard 相关状态明确拆成三层，而不是继续让 `currentBoard` 承担全部职责。

### 1. Transient Interaction State

只服务于一段手势周期：

1. 当前拖动中的 item transform
2. 当前缩放中的 item scale
3. 当前平移中的 viewport
4. guides / snap 结果
5. drag session 元数据

特点：

1. 高频更新
2. 不持久化
3. pointerup / cancel 后即可清空

### 2. Runtime Board State

表示当前已提交的 board 几何与元数据：

1. item transform
2. viewport
3. selected item
4. preview url
5. managed snapshot cache

特点：

1. 可供恢复与后续会话使用
2. 可以被 autosave
3. 更新频率必须显著低于 pointermove

### 3. Background Persist State

表示 durable 同步进度：

1. pending save queue
2. return commit state
3. item sync statuses
4. retry / unsynced 信息

特点：

1. 只反映后台任务进度
2. 不反向阻塞前台手势和切换

---

## 5.3 Browse-Mode Interaction 方案

### 现有问题

当前 browse-mode move / scale / pan 的实现把每次 pointer event 都直接写进 `currentBoard`，这是根本错误。

### 改造目标

browse-mode 需要变成真正的“瞬时交互优先”模式：

1. 拖动时只更新 transient transform
2. 缩放时只更新 transient scale
3. 平移/滚轮缩放时只更新 transient viewport
4. 只在 pointerup / cancel / 手势稳定点提交一次 durable board 更新

### 关键设计点

#### 1. 稳定 pointer listeners，不再依赖 `board`

`pointermove` / `pointerup` 的 window listener 必须只注册一次，改用 refs 读取最新状态：

1. `boardRef`
2. `interactionRef`
3. `transientTransformsRef`
4. `transientViewportRef`

禁止继续让监听 effect 依赖整份 `board`。

#### 2. move / scale 改为 local transient state

建议新增本地状态或轻量 interaction store：

1. `transientItemTransforms: Record<itemId, transform>`
2. `transientViewport`
3. `activeGuides`

渲染时优先取 transient 值；如果没有，再回落到 `currentBoard` 中的 committed 值。

这样拖动中的每一帧只会影响：

1. 当前 item
2. guides
3. 必要时 viewport

而不是整份 board。

#### 3. pointerup 时一次性 commit durable state

在 `pointerup / cancel` 时才调用：

1. `commitItemTransform(itemId, finalTransform)`
2. `commitViewport(finalViewport)`
3. `scheduleAutosave(...)`

拖动中不再重置 autosave timer。

#### 4. snap 目标在 drag start 时预计算

当前 `collectMoveSnap(...)` 每次 move 都扫描所有 items。

建议改成：

1. pointerdown 时基于当前 board 生成静态 snap target cache
2. drag 中只对 active item 和这份 target cache 计算
3. pointerup 后丢弃 cache

这样可以把每帧的读放在固定结构上，避免和 React/state 变更耦合。

#### 5. 拆分 item 组件，避免全 board re-render

建议把 item 渲染拆成独立 `ArtboardItemCard`，并满足：

1. `React.memo`
2. props 最小化
3. 拖动中只有 active item 和 guides 变化
4. toolbar 与静态 item 不应随 active item move 每帧重绘

#### 6. world / active item transform 使用更明确的 GPU-friendly 样式

建议至少保证：

1. active item 使用 `translate3d(...)`
2. active item 增加 `will-change: transform`
3. world / viewport transform 也保持在独立层级，避免无关 DOM 抖动

这不是根因修复，但作为配套细节应一起做。

#### 7. pan / zoom 与 move 同步收口

不要只修 move-item，再把 pan/zoom 留在旧路径。

`setViewport(...)` 也应拆成：

1. transient viewport 更新
2. pointerup / wheel settle 后再 commit durable viewport

否则 artboard 空间平移依然会卡。

---

## 5.4 Enter 方案

### 现有问题

当前桌面 enter 之前会 `await persistCurrentBoardState(...)`。

### 改造目标

点击 `Edit Canvas` 后，统一改为：

1. 立即创建 `linkedSession`
2. 立即 `mountCanvasEntryShell(...)`
3. 立即 `appMode = 'canvas-edit'`
4. 后台并行启动两个任务：
   - `resolveProjectData()`
   - `queueBoardPersistIfNeeded()`

### 关键设计点

#### 1. enter 不再等待 board 保存

`enterSelectedCanvasAction()` 不再把 `persistCurrentBoardState()` 作为前置 await。

改为：

1. 清除当前 autosave timer
2. 记录当前 board 有待写状态
3. 把保存请求并入后台 persist queue

只有两种情况仍允许阻塞：

1. 当前 board 根本不存在（非法状态）
2. 当前选中 item 缺失最基本的 in-memory snapshot 且无任何可读取来源（数据不完整）

#### 2. `.sutu` item identity 必须在创建时就稳定

为避免 enter 前必须“先保存一次才能有 source”，需要冻结一条约束：

1. 新建 artboard 时立即分配 temp `.sutu` 路径
2. 新建 managed canvas item 时立即分配稳定的 `item.id` / `canvasId`
3. enter 读取以 `item.id` + `.sutu` head 为准，不再依赖“必须先把 sidecar path 写出来”

#### 3. 桌面端增加 recent-item memory/LRU 预热

为让桌面 warm-path 更像 Web，建议增加两级预热：

1. board shell 打开后，在 idle 时预取 `lastOpenedItemId`
2. 用户 hover/select item 后，低优先级预取该 item 的 `.sutu` snapshot

缓存策略建议：

1. 常驻最近 1~3 个 item 的 `managedSnapshots`
2. 超出后按 LRU 淘汰，避免内存失控

#### 4. 预热 Canvas 模块和 layer loader

当前 `LazyCanvas` 和 `__loadLayerImages` 首次可用性也会影响 enter 首帧。

建议在 artboard idle 时做两件事：

1. `import('./components/Canvas')` 预热模块
2. 提前让 layer image loader 注册完成

---

## 5.5 Return 方案

### 现有问题

当前 return 在 UI 切换前先 `await buildCurrentProjectSnapshot()`。

### 改造目标

点击 `Return to Artboard` 后，统一改为：

1. 立即切回 `artboard-browse`
2. 保持 hidden background canvas 常驻
3. 后台构建 snapshot
4. snapshot 一完成就更新内存中的 item size / preview
5. 后台写 `.sutu`
6. 如需同步 ORA/PSD，则更晚执行，不阻塞前述步骤

### 关键设计点

#### 1. 删除 pre-return snapshot barrier

`returnToBoardAction()` 中以下同步步骤应被移除出主路径：

1. `buildCurrentProjectSnapshot(...)`
2. 任何 preview 重建
3. 任何磁盘写入

保留在前台的只剩：

1. zero-change fast-path 判定
2. `appMode = 'artboard-browse'`
3. `linkedSession -> null`
4. `returnCommitState = 'building-snapshot'`

#### 2. background canvas 变成真正的导出执行体

当前 hidden `LazyCanvas` 已存在，但只是过渡用法。

本轮应把它提升为正式机制：

1. return 后不立即销毁导出上下文
2. `buildCurrentProjectSnapshot()` 在 background canvas 上执行
3. 导出结束后，再根据状态释放 background canvas residency

#### 3. preview 更新早于最终持久化完成

当前 `applySnapshotToBoard(...)` 已经能根据 snapshot 更新 `documentSize` 和 preview。

应把这一步前移到：

1. snapshot 构建完成后
2. `.sutu` 持久化前

#### 4. 外部文件同步彻底降级为低优先级后台任务

如果当前 item 仍有关联 `sourcePath`（如 ORA/PSD 外部目标），则同步顺序改为：

1. 先提交 `.sutu` head
2. 再异步排队做 external target sync

对外部格式的理解应固定为：

> **它们是兼容导出目标，不是切换动作的前置条件。**

---

## 5.6 统一后台任务层

建议新增一层显式的 transition / persist queue，而不是继续把逻辑分散在多个 `void someAsync()` 调用里。

建议引入两个队列：

1. `artboardTransitionQueue`
   - 负责 enter hydrate / return snapshot build / preview update
2. `artboardPersistQueue`
   - 负责 board save / `.sutu` head persist / retry / external sync

队列要求：

1. 同一 item 的任务串行化
2. 新任务可合并旧任务，避免重复写
3. `all` 优先级覆盖 `none`
4. 保留最后一次成功 / 失败时间与错误

最小任务类型建议：

1. `commit-browse-transform`
2. `commit-browse-viewport`
3. `persist-board-shell`
4. `load-canvas-snapshot`
5. `hydrate-canvas-layers`
6. `build-return-snapshot`
7. `persist-sutu-head`
8. `sync-external-target`
9. `retry-unsynced-item`

---

## 5.7 桌面端后端 I/O 方案

桌面端要做到真正后台化，前端改“不 await”还不够，Rust 侧也要给出稳定执行边界。

建议以下命令统一迁移到 blocking worker：

1. `save_project_v2`
2. `load_project_v2`
3. `save_sutu_board`
4. `load_sutu_board`
5. `load_sutu_canvas_snapshot`

执行策略：

1. `tauri::async_runtime::spawn_blocking(...)`
2. 所有 SQLite / zip / image encode 操作都在 blocking worker 完成
3. 前端只拿 Promise，不把具体线程语义耦合到 store

收益：

1. 后台任务可真正并发于前端渲染
2. browse / enter / return / autosave 更容易按优先级排队
3. 后续可继续扩展 checkpoint / compact / GC，而不污染 UI 路径

---

## 6. 详细落地步骤

## Phase 0：埋点与基线

目标：先把当前 browse / enter / return 的分段时延测清。

改动点：

1. 复用 `src/artboard/perf.ts`
2. 为以下阶段补齐统一 label：
   - `browse move frame`
   - `browse pan frame`
   - `browse commit transform`
   - `browse commit viewport`
   - `enter click -> mode switch`
   - `enter project load`
   - `enter shell ready`
   - `enter layer hydrate`
   - `return click -> mode switch`
   - `return snapshot build`
   - `return preview update`
   - `return persist sutu`
   - `return sync external`

产出：

1. 桌面/Web 各自的基线日志样本
2. P50/P95 数据
3. 至少 50 items / 200 items 场景下的 drag frame 数据

---

## Phase 1：重构 browse-mode 热路径

目标：先把 move / scale / pan 从 durable-state 热路径里拿出来。

主要改动文件：

1. `src/components/Artboard/ArtboardWorkspace.tsx`
2. `src/stores/artboard.ts`
3. 新增 `src/artboard/interactionRuntime.ts` 或同类模块
4. 如需要，新增 `src/components/Artboard/ArtboardItemCard.tsx`

实施步骤：

1. 把 window pointer listeners 改成稳定注册，使用 refs 读取最新状态
2. 引入 `transientItemTransforms` / `transientViewport` / `guides` 层
3. move / scale / pan 期间只更新 transient state
4. `pointerup / cancel` 时一次性 commit board
5. autosave 只在 commit 后触发，不再每 move tick 重置
6. snap targets 在 drag start 时预计算
7. 拆 item 组件并 `React.memo`，避免整棵 board 每帧重绘

验收：

1. 50 items 下 move / scale / pan 明显顺滑
2. 200 items 下仍可稳定交互，不出现明显卡顿
3. drag 热路径中不再出现 store 全量写与 autosave reset

---

## Phase 2：移除 enter 前台 persist barrier

目标：点击 item 后立即进入 canvas shell。

主要改动文件：

1. `src/artboard/storeCanvasNavigation.ts`
2. `src/stores/artboard.ts`
3. 新增 `src/artboard/persistQueue.ts` 或同类模块

实施步骤：

1. 在 `enterSelectedCanvasAction()` 中移除 `await persistCurrentBoardState(...)`
2. 改为：
   - cancel autosave timer
   - enqueue `persist-board-shell`（若有 dirty board）
   - 立即 `activateLinkedCanvasEntry(...)`
3. 把 enter 前失败语义收窄到“没有任何可读取 snapshot 来源”
4. 为新建 canvas / temp board 增加更稳定的“创建即有 identity”约束

验收：

1. 桌面端点击 item 后不再先出现 `persisting-board` 停顿
2. 即使后台 board persist 尚未完成，canvas shell 也能立刻出现

---

## Phase 3：移除 return 前台 snapshot barrier

目标：点击 Return 后立即回到 artboard。

主要改动文件：

1. `src/artboard/storeCanvasNavigation.ts`
2. `src/artboard/returnCommit.ts`
3. `src/App.tsx`

实施步骤：

1. `returnToBoardAction()` 不再在切 mode 前 `await buildCurrentProjectSnapshot()`
2. 切回 artboard 后立即启动 background return commit
3. background canvas 在 return commit 存活期间保持导出能力
4. snapshot 构建完成后立即更新 board item preview / size / managedSnapshots
5. `.sutu` persist 与 external sync 继续后台执行

验收：

1. dirty return 不再卡在 canvas 里等待 snapshot build
2. 用户先看到 artboard，preview 随后刷新

---

## Phase 4：提升桌面 warm-path 命中率

目标：让桌面端更接近 Web 的“点开就有”。

主要改动文件：

1. `src/artboard/persistence.ts`
2. `src/stores/artboard.ts`
3. 新增 `src/artboard/snapshotCache.ts` 或同类模块

实施步骤：

1. board shell 打开后 idle 预取 `lastOpenedItemId`
2. 选中/hover item 后低优先级预取 managed snapshot
3. 增加 1~3 项桌面 recent-item LRU cache
4. 如果命中内存 cache，则直接 `mountProjectShellIntoDocument(...)`

验收：

1. 同一 board 内反复进入最近几个 item 时，桌面体感与 Web 接近
2. 不为首屏 board shell 引入新的前台阻塞

---

## Phase 5：预热 Canvas 运行时

目标：消掉首次进入时的模块懒加载和 loader 就绪抖动。

主要改动文件：

1. `src/App.tsx`
2. `src/appLazyComponents.tsx`
3. `src/artboard/canvasEntry.ts`

实施步骤：

1. 在 artboard idle 时预加载 `LazyCanvas`
2. 提前注册 layer image loader 就绪事件
3. 若已预热完成，enter overlay 只承担 hydrate 提示，不再等待模块下载

验收：

1. 首次 enter 的 fallback overlay 明显缩短
2. 之后 enter 不再受到代码分割抖动影响

---

## Phase 6：桌面后端 I/O 真后台化

目标：把 Tauri 侧重 I/O 完整移到 blocking worker。

主要改动文件：

1. `src-tauri/src/commands/commands_brush_and_io.rs`
2. `src-tauri/src/commands/commands_workspace.rs`
3. 若需要，新增 `src-tauri/src/io_tasks.rs` 或同类模块

实施步骤：

1. 将 `save_project_v2 / load_project_v2` 包到 `spawn_blocking`
2. 将 `save_sutu_board / load_sutu_board / load_sutu_canvas_snapshot` 包到 `spawn_blocking`
3. 保持命令签名不变，前端无需感知线程实现

验收：

1. 大图 / 多图层 / 大 preview 情况下，后台 I/O 不影响前端交互连续性
2. 返回 artboard 后继续拖动画板或再次进入其他 item，不出现明显主线程卡顿

---

## Phase 7：失败补偿与关闭语义

目标：在“先切 UI、后写盘”的模型下守住正确性。

主要改动文件：

1. `src/artboard/returnCommit.ts`
2. `src/stores/artboard.ts`
3. 如需要，`src/artboard/persistence.ts`

实施步骤：

1. 统一 `saving / retrying / unsynced` 的 item 状态语义
2. return commit 失败时，不回退 UI，只保留 retry 能力
3. 当存在 active unsynced item 或 active return commit 时，关闭应用需要明确提示或先尝试 flush
4. autosave / retry / explicit save 统一走 persist queue

验收：

1. 异常情况下不会因为后台写失败而丢掉用户刚刚看到的 board 更新
2. 用户可以明确知道哪些 item 仍未 durable

---

## 7. 建议改动清单

高优先级代码触点：

1. `src/components/Artboard/ArtboardWorkspace.tsx`
2. `src/stores/artboard.ts`
3. `src/artboard/storeCanvasNavigation.ts`
4. `src/artboard/returnCommit.ts`
5. `src/artboard/canvasEntry.ts`
6. `src/App.tsx`
7. `src/artboard/persistence.ts`
8. `src-tauri/src/commands/commands_brush_and_io.rs`
9. `src-tauri/src/commands/commands_workspace.rs`

建议新增模块：

1. `src/artboard/interactionRuntime.ts`
2. `src/components/Artboard/ArtboardItemCard.tsx`
3. `src/artboard/persistQueue.ts`
4. `src/artboard/transitionQueue.ts`
5. `src/artboard/snapshotCache.ts`

---

## 8. 风险与控制

## 风险 1：transient state 与 committed board 状态不一致

控制：

1. 每次 pointerdown 固定 drag session
2. pointerup / cancel 统一走 commit 函数
3. commit 后立即清空 transient state

## 风险 2：UI 已返回，但后台 snapshot/export 失败

控制：

1. item 保持 `unsynced`
2. preview 仅在 snapshot 真正生成后替换
3. 提供 retry，不反向卡住 UI

## 风险 3：return 后 background canvas 过早销毁

控制：

1. 以 `returnCommitState` 作为 residency 生命周期信号
2. 未完成 snapshot/export 前，不释放导出上下文

## 风险 4：多次快速 enter/return 造成任务乱序

控制：

1. 每次 enter/return 都绑定 sessionId
2. 任务完成时必须校验当前 session 是否仍有效
3. 同 item persist task 串行化，后任务覆盖前任务

## 风险 5：预热过度导致内存上涨

控制：

1. LRU 仅保留最近 1~3 个 managed snapshot
2. 预热只在 idle 触发，不抢主路径资源

## 风险 6：`.sutuboard` 旧路径继续拖累设计

控制：

1. 本轮 parity 明确只围绕 `.sutu`
2. 旧路径只保留打开/迁移能力，不作为体验目标继续补丁优化

---

## 9. 验证计划

## 9.1 单元测试

必须新增或更新以下测试：

1. browse-mode move 时不再每 tick 写 committed board
2. browse-mode pointer listeners 在拖动过程中不重复重绑
3. pointerup 后才 commit item transform / viewport
4. `enterSelectedCanvasAction` 点击后先切 `canvas-edit`，不 await board persist
5. `returnToBoardAction` dirty 情况下先切 `artboard-browse`，再后台 build snapshot
6. background return commit 失败后 item 进入 `unsynced`
7. persist queue 的 coalesce / 覆盖 / retry 语义
8. session 失效时，过期 hydrate / return commit 不得回写当前 store

## 9.2 集成测试

1. temp `.sutu` board 新建 canvas 后立即 enter
2. dirty canvas return 后立即再次 enter 另一个 item
3. return 过程中 preview 更新不应阻塞 UI
4. 桌面端 `.sutu` board 打开后 recent item warm enter
5. 50 / 200 items 下 move / scale / pan 交互仍可用

## 9.3 手工回归

桌面端必须至少覆盖：

1. 1 张 item / 20 张 item / 100 张 item / 200 张 item 的 board
2. 单层 / 多层 / 大尺寸文档
3. move item
4. scale item
5. pan board
6. zero-change return
7. dirty return
8. resize 后 return
9. return 失败后的 retry
10. 连续 enter/return 压力操作

## 9.4 指标验收

必须保留 perf 日志并记录：

1. 桌面 browse move / pan P50/P95
2. 桌面 enter/return P50/P95
3. Web browse move / enter / return P50/P95
4. parity 前后对比

若桌面 browse-mode P95 仍明显高于 Web，优先继续检查：

1. 是否还有 committed board 高频写入
2. 是否还有非 active item 的大范围重渲染
3. 是否还有 pointer listener / effect churn

---

## 10. 建议执行顺序

建议按下面顺序推进，而不是继续把 enter/return 当成唯一主线：

1. 先做 Phase 0，拿到 browse / enter / return 的真实基线。
2. 再做 Phase 1，先修 browse-mode move / scale / pan 热路径。
3. 然后做 Phase 2，消掉 enter 前台 persist barrier。
4. 接着做 Phase 3，消掉 return 前台 snapshot barrier。
5. 之后做 Phase 4 和 Phase 5，补 warm-path 与预热。
6. 最后做 Phase 6 和 Phase 7，把桌面后端 I/O 与失败补偿收口。

原因很简单：

1. 如果 artboard 中拖一个 item 都卡，说明热路径架构还没站稳。
2. 在热路径没改对之前，继续优化 enter/return 只能修局部症状。
3. 先把 browse-mode 改成 transient-first，后续 enter/return 的后台化才不会继续踩同类问题。

---

## 11. 最终建议

这轮不要再继续做“桌面端某一步再快一点”的补丁式优化，而是按优先级先改对状态边界：

1. **browse-mode move / scale / pan 不再每帧写 durable board。**
2. **enter 不再等待保存。**
3. **return 不再等待 snapshot。**
4. **preview 更新早于最终持久化完成。**
5. **`.sutu` 是桌面主工作格式，ORA/PSD 只做后台兼容同步。**
6. **桌面与 Web 共用一套 transient-first + shell-first 状态机。**

只要先把第 1 条做对，artboard 的“最简单操作也卡”的问题才能先消掉；在这之后，第 2 到第 6 条才会把桌面端整体体验真正拉到接近 Web 的水平。