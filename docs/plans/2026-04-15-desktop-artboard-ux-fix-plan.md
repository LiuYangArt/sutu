# Desktop Artboard UX Fix Plan

> 日期：2026-04-15  
> 状态：Draft v1，待实施  
> 计划置信度：0.96（高）  
> 关联文档：[2026-04-14-artboard-canvas-desktop-web-parity-plan.md](./2026-04-14-artboard-canvas-desktop-web-parity-plan.md) [2026-04-15-sutu-workspace-performance-refactor-plan.md](./2026-04-15-sutu-workspace-performance-refactor-plan.md)  
> 一句话结论：桌面端 `artboard` 当前最大问题不是单点 I/O 慢，而是把 `ephemeral UI state`、`deferred layout persistence`、`enter/return navigation state`、`durable persistence` 四类状态错误地耦合到了同一条实时保存与交互门控链上；本次必须先把四类状态拆开，再收口 enter / return / app-exit 的正确后台保存语义。

---

## 1. 目标

本计划只解决桌面端 `artboard` 体验问题，不扩展功能。

必须达成的目标：

1. 在 `artboard` 中移动/缩放 canvas item、平移/缩放 viewport、切换 snap/grid、切换选中项时，不再触发实时保存；只有 `add/delete canvas` 这类拓扑变更需要及时进入保存链。
2. `artboard` 中选中/拖动/双击进入编辑，不能再被 return commit、后台保存、preview 持久化等链路卡住。
3. 进入 canvas 编辑时，loading 必须在模式切换后立即可见，不能先出现透明/空白 canvas。
4. 退出 canvas 编辑时，artboard preview 必须立即从内存结果刷新，不等待磁盘保存完成。
5. 所有保存都不应在用户可感知的主交互路径上形成阻塞；失败只影响同步状态和重试，不影响当前可操作性。
6. 应用退出时，保存应表现为“异步收尾”，而不是“可见 UI 上同步等待”。

---

## 2. 本次问题的直接结论

当前体验差，根因不是一句“保存慢”。真正的问题有四层。

### 2.1 不同价值层级的 board 变更被错误纳入同一条实时保存链

当前 `artboard` 中实际混了三类完全不同的变更：

1. 纯 UI / 会话态：viewport 平移与缩放、选中项切换、snap / grid 开关。
2. 低优先级布局持久化：canvas item 拖动与缩放。
3. 高优先级拓扑持久化：add/delete canvas。

这三类状态不应该共用同一条“变更了就 autosave”的策略。

其中：

1. 纯 UI / 会话态本质上不应进入实时 durable 保存链。
2. canvas 位置/缩放虽然最终要持久化，但不需要实时保存，只应并入下一次有意义的 durable 保存点。
3. 只有 add/delete canvas 这类拓扑变更，才需要及时进入保存链。

但当前实现把这批状态的变更统一调度到 `scheduleArtboardAutosave(...)`，结果是：

1. 用户只是在拖动/浏览，持久化链路却在不断被重置与触发。
2. 即使最终走的是 metadata-only save，也仍然会发生 request build、IPC、SQLite 事务与锁竞争。
3. “高频手势”和“低价值布局调整”被错误地绑定到了“实时持久化语义”。

这是设计错误，不是优化不够。

### 2.2 return/save 状态被错误当成交互禁用条件

当前 `ArtboardWorkspace` 里，`returnCommitState !== 'idle' || canvasEntryState !== 'idle'` 会被整体视为 `canvasEntryBlocked`。

这直接导致：

1. return commit 一开始，artboard 立即变成“不可选中、不可拖动、不可双击进入”。
2. preview 已经可以从内存更新了，但因为状态机还没 `idle`，用户仍然被硬锁住。
3. “后台保存进行中”被错误解释成“前台交互必须冻结”。

这同样是设计错误，不是偶发 bug。

### 2.3 enter loading 的显示时序写错了

当前进入编辑的状态时序是：

1. 先 `mountCanvasLoadingShellIntoDocument(...)`，把文档切成一个 loading shell。
2. store 状态设为 `canvasEntryState = 'shell-ready'`。
3. 只有 project load 完成后，才把状态切到 `hydrating-layers`。
4. 而 `AppCanvasWorkspace` 的 loading overlay 只在 `hydrating-layers` 或 `failed` 时显示。

结果就是：

1. 用户先看到一个透明/空白 canvas。
2. 若干百毫秒到数秒后，loading 才出现。

这不是“慢一点”，而是 loading 反馈时序错了。

### 2.4 return preview 实际已可内存刷新，但 UI 仍被保存语义拖住

当前 return commit 实际已经在持久化前做了正确的一步：

1. 构建 snapshot。
2. 调 `applySnapshotToBoard(...)`。
3. 先把 `currentBoard`、`previewUrls`、`managedSnapshots` 更新到内存。
4. 然后才开始 `persistBoard()`。

这说明“退出编辑后 artboard preview 不能立即刷新”并不是因为没有结果，而是因为：

1. UI 仍被 `returnCommitState` 错误门控。
2. 用户看到的是“保存状态阻塞”，不是“预览不可得”。

---

## 3. 范围与非目标

## 3.1 范围内

本次方案覆盖以下链路：

1. `artboard browse` 中 canvas item move / scale / select。
2. `artboard browse` 中 viewport pan / zoom。
3. `artboard -> canvas-edit` 的进入时序、loading 时序与 warm/cold path 策略。
4. `canvas-edit -> artboard` 的 preview 更新、后台 return commit、交互门控。
5. 桌面端 app exit 时的 board save 语义。

## 3.2 范围外

本次明确不做：

1. 重新设计 `.sutu` 存储 schema。
2. 改造 brush / renderer 主链。
3. 改 Web 端行为。
4. 解决所有 SQLite/codec 性能问题；本次只修 UX 主链和触发语义。

---

## 4. 需要冻结的新原则

## 4.1 Transient-First

所有高频交互先写 transient state，只在明确提交点合并回 durable state。

必须适用到：

1. browse viewport pan / zoom。
2. item move / scale。
3. enter / return 中的中间导航态。

## 4.2 Memory-First Preview

只要内存中已经有足够生成 artboard preview 的结果，就必须先更新 UI，再异步持久化。

preview 的用户语义是“当前看到的最新画面”，不是“已完成落盘的画面”。

## 4.3 Save-Is-Background

后台保存是同步状态，不是交互门禁。

可见规则：

1. 可以显示 `saving / retrying / unsynced`。
2. 不可以因为 `saving` 就整体禁用选中、移动、进入编辑。

## 4.4 Exit-Is-Handoff

退出应用的正确语义不是“用户盯着窗口等保存结束”，而是：

1. 前台交互先结束。
2. 窗口进入退出态或隐藏。
3. 后台完成 bounded flush。
4. 失败则进入恢复/补偿，不应在可见 UI 上长时间阻塞。

---

## 5. 状态分层模型

本次必须把 `artboard` 相关状态明确切成四层。

## 5.1 Ephemeral UI State

只服务当前会话体验，不作为实时落盘对象。

包括：

1. viewport offset / scale。
2. selected item。
3. hover / transient guides。
4. item 拖动中的中间 transform。
5. snap / grid 开关。

规则：

1. 变更时不触发 autosave。
2. 不承诺实时落盘。

## 5.2 Deferred Layout Persistence

属于最终要持久化的 board 布局结果，但不需要实时保存。

包括：

1. canvas item 的最终位置。
2. canvas item 的最终缩放。
3. 未来若有同类“排布类布局结果”，也归入这一层。

规则：

1. 拖动/缩放过程中不触发实时保存。
2. 交互结束后只更新内存中的 durable board 结果。
3. 仅在下一次有意义的 durable 保存点一并落盘，例如 add/delete canvas、显式保存、退出 flush、return commit 等。

## 5.3 Navigation Runtime State

只描述“正在进入编辑/正在返回 artboard/正在同步”的过程，不是 durable 数据本身。

包括：

1. `canvasEntryState`
2. `canvasHydrationSessionId`
3. `returnCommitState`
4. `returnCommitItemId`
5. `returnCommitError`

规则：

1. 只驱动 overlay、loading、sync badge。
2. 不应直接决定 browse 交互是否整体禁用。

## 5.4 Durable Persistence State

真正需要落盘、同步和重试的内容。

包括：

1. board 拓扑结构，例如 add/delete canvas。
2. managed snapshot。
3. preview 数据。
4. dirty tile payload。
5. item sync status。
6. 已进入保存点的 deferred layout persistence 结果。

规则：

1. 只在明确保存点进入持久化。
2. `add/delete canvas` 属于应及时进入保存链的 durable 变更。
3. `move/scale canvas` 属于 deferred layout persistence，只有并入保存点时才转入这一层。
4. 与 UI 态、导航态分开建模。

---

## 6. 目标交互语义

## 6.1 Browse 模式

目标语义：

1. 选择 canvas item 是纯前台交互，不触发实时保存。
2. 拖动/缩放 canvas 排布时，不触发实时保存；交互结束后只更新内存中的布局结果。
3. viewport 平移/缩放是纯前台交互，不触发实时保存。
4. snap/grid 只影响本次会话表现，不触发实时保存。
5. 只有 `add/delete canvas` 这类拓扑变更，需要及时进入保存链。
6. 后台保存进行中，browse 仍可正常继续操作。

允许存在的反馈：

1. item 角标显示 `saving / retrying / unsynced`。
2. toolbar 可显示轻量 sync 状态。

不允许再出现：

1. return commit 期间整个 artboard 不可点击。
2. preview 刷新前必须等 `returnCommitState = idle`。
3. browse 高手势频率时触发 metadata-only save 抖动。

## 6.2 Enter Canvas

目标语义：

1. 用户点击进入编辑后，当帧切模式。
2. loading overlay 当帧可见。
3. shell mount 与 project load 可后台继续，但用户不会先看到透明空白 canvas。
4. warm path 优先命中 memory/cache；冷路径允许慢，但 loading 必须立即稳定。
5. enter 不再因为无意义的 metadata persist 成为前台 barrier。

## 6.3 Return To Artboard

目标语义：

1. 用户点击返回后，当帧回到 artboard。
2. 当前编辑结果立即生成 preview，并直接写入 `previewUrls`。
3. 后台 return commit 继续落盘，但不锁住 browse。
4. 持久化失败时，preview 仍保留最新内存结果，只把 sync status 标成 `retrying / unsynced`。

## 6.4 App Exit

目标语义：

1. 退出时不在可见窗口上做同步等待。
2. 若在 `artboard-browse`，对 pending board changes 进行后台 flush。
3. 若有 active return commit，优先把当前内存结果接管到最终 flush 任务里，而不是先把 UI 锁住等它完成。
4. 失败时依赖 checkpoint / recovery，而不是卡住窗口不退出。

---

## 7. 具体实施方案

## 7.1 Workstream A：移除 UI 态实时保存

目标：把所有纯 UI / 交互态从 `scheduleArtboardAutosave(...)` 脱钩。

涉及状态：

1. `setViewport(...)`
2. `updateItemTransform(...)`
3. `toggleSnap(...)`
4. `toggleGrid(...)`
5. 若存在 browse 选择变更触发保存，也一并脱钩

实施原则：

1. viewport、selection、snap/grid 修改只更新 store 内存。
2. `updateItemTransform(...)` 在 browse 中只写入内存里的 deferred layout result，不再触发实时保存。
3. 不再触发 `writeMode: 'none'` 的 autosave。
4. 只有真正 durable 的保存点才进入 persist queue，例如 `add/delete canvas`、return commit 产出新 preview/snapshot、显式保存、退出 flush。

预期收益：

1. 浏览与拖动不再制造 metadata-only save 噪音。
2. `database is locked` 这类无意义冲突显著减少。
3. browse 体感先恢复到“纯前台交互”。

## 7.2 Workstream B：拆掉错误的交互门控

目标：`returnCommitState` 与 `canvasEntryState` 不再整体映射为 `canvasEntryBlocked`。

目标重构：

1. `enter overlay state` 仅控制 enter loading/failure 展示。
2. `return sync state` 仅控制 item sync badge / saving indicator。
3. browse 交互只在极少数真实危险状态下才禁用，例如当前 item 仍处于不可重入的 enter shell 初始化瞬间；return saving 不在此列。

必须保证：

1. return commit 进行中，可继续选中其他 item。
2. return commit 进行中，可拖动其他 item。
3. return commit 进行中，可再次进入编辑。
4. 失败时只出现 sync 状态，不冻结 artboard。

## 7.3 Workstream C：修正 enter loading 时序

目标：进入编辑时 loading 立即出现。

正确时序应为：

1. `activateLinkedCanvasEntry(...)` 进入 `canvas-edit`。
2. 状态立即进入“loading 可见态”。
3. shell mount 可继续，但 overlay 已覆盖前台。
4. project load 完成后再切到 hydrate / ready。

建议策略：

1. `shell-ready` 视为 loading 态，而不是“尚不显示 loading 的中间态”。
2. `AppCanvasWorkspace` 中 overlay 的显示条件需要覆盖 `shell-ready`。
3. loading 文案可以区分 `preparing` 与 `hydrating`，但用户视觉上必须是连续 loading，不得中空。

## 7.4 Workstream D：收紧 enter 的保存语义

目标：进入编辑时不再为了 board metadata 做额外前台保存。

原则：

1. 若内存/缓存里已有 managed snapshot，直接进入编辑。
2. 若 `.sutu` 内可按 item 冷加载，直接进入 shell，再后台读取。
3. 进入编辑期间，不为 viewport/selection/snap/grid 这类 UI 态做 metadata-only persist。
4. 仅在真正需要 durable 新 head 时，才后台提交。

预期：

1. 热路径继续走 memory。
2. 冷路径慢点可以接受，但不再叠加无意义 metadata-only save。

## 7.5 Workstream E：收紧 return 的 preview 与保存语义

目标：退出编辑时，“先预览、后保存”成为固定语义。

当前已有正确基础：

1. `applySnapshotToBoard(...)` 能先算出 `nextBoard + previewUrl`。
2. `previewUrls` 已经能在 `persistBoard()` 前更新。

本次需要进一步钉死：

1. preview 刷新不依赖 `returnCommitState = idle`。
2. preview 一旦更新，browse 交互立刻恢复。
3. `returnCommitState = saving-board` 只代表后台同步，不代表前台禁用。
4. 若保存失败，只把 item 标成 `retrying / unsynced`，不回退 preview。

## 7.6 Workstream F：修正 app exit 保存语义

目标：退出应用时表现为异步收尾，而不是同步卡住。

建议模型：

1. 退出请求到来后，先让 UI 进入隐藏/退出态。
2. 将当前 board flush 封装为 bounded async finalization job。
3. 若已有 return commit 在跑，finalization job 接管其结果，不再在可见 UI 上等待状态回到 `idle`。
4. 设置最大等待预算；超时则依赖 checkpoint / recovery，而不是无限等待。

边界说明：

1. 这里的“异步保存”不是“进程直接退出不管结果”。
2. 正确语义是“对用户不可见的后台收尾”，而不是“数据放弃落盘”。

---

## 8. 建议修改范围

本次实施预计主要涉及：

1. `src/stores/artboard.ts`
2. `src/artboard/storeAutosave.ts`
3. `src/components/Artboard/ArtboardWorkspace.tsx`
4. `src/components/Artboard/ArtboardItemCard.tsx`
5. `src/AppCanvasWorkspace.tsx`
6. `src/artboard/linkedCanvasSession.ts`
7. `src/artboard/canvasEntry.ts`
8. `src/artboard/storeCanvasNavigation.ts`
9. `src/artboard/returnCommit.ts`
10. `src/App.tsx`

其中：

1. `artboard.ts` 负责切断 UI 态 autosave。
2. `ArtboardWorkspace.tsx / ArtboardItemCard.tsx` 负责拆掉错误门控。
3. `AppCanvasWorkspace.tsx / canvasEntry.ts / linkedCanvasSession.ts` 负责 enter loading 时序。
4. `returnCommit.ts / App.tsx` 负责 return/app-exit 的后台同步语义。

---

## 9. 分阶段执行顺序

## Phase 0：先修错误触发与错误门控

先做：

1. 脱钩 UI 态 autosave。
2. 移除 `returnCommitState` 对 browse 交互的整体封锁。

理由：

1. 这是用户当前最直接感知的问题。
2. 改动局部、收益立竿见影。
3. 不依赖更深的 codec / storage 改造。

## Phase 1：修 enter loading 即时显示

再做：

1. `shell-ready` 立即显示 overlay。
2. 清掉“透明 canvas -> 过一会才 loading”的错误时序。

理由：

1. 用户感知极强。
2. 风险小，回报高。

## Phase 2：压缩 enter 冷路径附带开销

再做：

1. 排查 enter 时无意义 metadata persist。
2. 保证冷路径只做必要加载，不做无意义保存。

## Phase 3：收口 return preview / app-exit 语义

最后做：

1. 固化 memory-first preview。
2. 改 app exit 为 bounded async finalization。

理由：

1. 这部分涉及生命周期与失败补偿，风险比 Phase 0/1 高。
2. 需要在前两阶段稳定后再收口。

---

## 10. 验收标准

## 10.1 体验验收

1. 在 artboard 中连续拖动 canvas item 10 秒，不出现因保存导致的明显卡顿。
2. 在 artboard 中连续平移/缩放 viewport，不出现保存带来的可感知顿挫。
3. 进入 canvas 编辑时，点击后第一帧即可看到 loading，不再出现透明空白过渡。
4. 退出 canvas 编辑后，artboard preview 在模式切换后立即可见更新。
5. return commit 进行中，仍可立即继续选中、拖动、双击其他 canvas。

## 10.2 日志/埋点验收

以下异常信号必须明显收敛：

1. browse 高频交互期间，不再频繁出现 `metadata_only` save roundtrip。
2. return 期间不再出现 `artboard-selection-blocked` 作为正常事件。
3. enter 冷路径上，loading overlay 的可见时刻必须先于或等于 project load 开始时刻。

以下指标建议作为验收观察值：

1. 热路径 `enter canvas total` 目标接近当前 memory path，优先压到 `< 250ms`。
2. return 模式切换后到“可再次交互”的时间目标 `< 16ms`，不等待后台保存。
3. browse 高频手势期间，内部 save queue 不应被 UI 态噪音持续喂入。

## 10.3 正确性验收

1. preview 立即刷新后，即使后台保存失败，也不回退成旧图。
2. `retrying / unsynced` 状态可见且可恢复。
3. 显式保存后，durable 数据仍完整落盘。
4. 应用退出后，恢复逻辑仍能兜住最后一次未完全写完的状态。

---

## 11. 风险与控制

## 风险 1：非实时保存后，用户担心下次打开丢失 viewport / snap / grid 或最新布局

应对：

1. viewport / snap / grid 继续视为低价值会话态，不作为高优 durable 数据。
2. canvas 位置/缩放属于 deferred layout persistence，只在下一次 durable 保存点一并落盘。
3. 若后续确实要提高布局结果的落盘频率，也只能并入明确保存点，不能回到实时保存。

## 风险 2：放开 return 期间交互后，后台任务与新的 enter/return 发生乱序

应对：

1. 继续依赖 `sessionId / itemId / boardId` 做任务有效性判断。
2. 新的 enter/return 必须可取消旧任务的 UI 接管权。
3. 背景任务失效后只能丢弃结果，不能覆盖新前台状态。

## 风险 3：app exit 改成后台 finalization 后，进程过早结束导致保存丢失

应对：

1. 不是 fire-and-forget，而是 bounded finalization。
2. 超时后依赖 checkpoint / recovery。
3. 必须补退出场景的手工回归。

## 风险 4：loading overlay 提前显示后，误遮挡已可交互内容

应对：

1. 明确 `ready` 才解除 overlay。
2. `shell-ready` 与 `hydrating-layers` 都保持 loading 可见。

---

## 12. 推荐执行顺序

1. 先从 `artboard.ts` 移除 UI 态 autosave 调用。
2. 再拆 `ArtboardWorkspace.tsx / ArtboardItemCard.tsx` 的 `canvasEntryBlocked` 语义。
3. 再修 `AppCanvasWorkspace.tsx / canvasEntry.ts` 的 loading 显示时序。
4. 再收口 `returnCommit.ts` 与 `App.tsx` 的 preview/app-exit 语义。
5. 最后用 perf 日志与手测回归确认没有新的任务乱序问题。

---

## 13. 最终决策

这次不再把问题描述成“保存有点慢，需要继续优化”。

必须明确：

1. `artboard` 中 viewport / selection / snap-grid 的实时保存，以及 canvas move/scale 的实时保存，本身就是错误设计，必须删除，而不是优化频率。
2. `returnCommitState` 导致 browse 交互整体冻结同样是错误设计，必须拆掉，而不是缩短等待时间。
3. enter loading 晚出现是时序错误，必须先修正反馈，再谈冷路径速度。
4. return preview 必须以内存结果为准，保存失败只能影响 sync 状态，不能影响当前显示与可操作性。

本计划按以上四条作为实施红线，后续实现不得再回到“任何 board mutation 都顺手 autosave”“后台保存顺手锁交互”这种旧路。