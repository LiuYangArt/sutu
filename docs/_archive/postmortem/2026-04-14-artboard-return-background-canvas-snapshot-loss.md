# Artboard 返回后看似保存成功但实际写入白板快照（2026-04-14）

## 问题现象

本次问题经历了两个阶段：

1. 最初从 `canvas` 返回 `artboard` 时，保存链路会出现 `database is locked`，导致返回后的内容无法稳定落盘。
2. 串行化保存后，报错消失，但用户继续反馈“看上去没报错了，依然没存上”。
3. 前端日志已经显示：返回提交会把目标 item 标脏，并把 `dirtyManagedIds / dirtyPreviewIds / dirtyTileItemIds` 正确送进 `.sutu` 保存请求。
4. 最终用户复现时，保存目标是 session `.sutu`，保存请求成功发出，但重新进入 canvas 后看到的仍然是白板/旧内容。

也就是说，后半段问题不再是“没有触发保存”，而是“保存时抓到的快照内容本身不对”。

## 影响范围

- 返回导航：`src/artboard/storeCanvasNavigation.ts`
- 返回提交：`src/artboard/returnCommit.ts`
- 保存调试：`src/stores/artboard.ts`
- 应用壳层：`src/App.tsx`

## 根因分析

### 1. 第一层根因：`.sutu` 返回提交漏标 managed snapshot dirty

第一次定位出的真实问题是：

1. `returnCommit` 会更新内存里的 `managedSnapshots[itemId]`。
2. 但桌面端只要 `linkedSession.sourcePath` 存在，就会把 `dirtyManagedItemIds[itemId]` 清掉。
3. 对 `.sutu` board 来说，这个判断是错的，因为 `.sutu` 仍然需要把最新 managed snapshot 写回当前 board head。

这解释了“没有报错但没存上”的第一部分现象。

### 2. 第二层根因：返回后后台导出拿到了错误的画布实例

修完 dirty 标记后，日志已经证明：

1. 返回提交路由正确。
2. `.sutu` 保存请求正确。
3. `dirtyManagedIds` 非空。

但内容仍然没存上，说明问题已经从“保存是否触发”转移到“保存时拿到的 snapshot 是否正确”。

真正的结构性根因是：

1. 当前 canvas 像素主要驻留在前台 `LazyCanvas` 的 `LayerRenderer / GPU` 实例中，而不是直接驻留在 artboard store 里。
2. 旧实现为了追求“先切模式再后台保存”，会先把 `appMode` 切回 `artboard-browse`。
3. 切模式后，前台 canvas 会卸载；同时 `App.tsx` 又会因为 `returnCommitState !== 'idle'` 挂一个 background `LazyCanvas`。
4. 这个 background canvas 是重新挂载的壳，它有文档状态，但没有前台编辑中的实时像素上下文。
5. 于是后台 `buildCurrentProjectSnapshot()` 虽然执行成功，拿到的却是空壳 renderer 导出的白板/旧快照。

问题本质不是“异步没等完”，而是“返回后导出源已经不是刚刚编辑过的那块活画布”。

## 关键证据

用户提供的日志已经证明前端保存链路本身是通的：

1. `return commit snapshot persist routing`
   - `isSutuBoardSession: true`
   - `shouldRewriteManagedSnapshot: true`
2. `persist board request`
   - `isSutuTarget: true`
   - `managedSnapshotWriteMode: 'dirty'`
   - `dirtyManagedIds` 含当前 item
   - `dirtyPreviewIds` 含当前 item
   - `dirtyTileItemIds` 含当前 item

既然这些都正确，就不能继续把排查重点放在“有没有发保存请求”，而应转向“请求里携带的 snapshot 内容是不是来自正确实例”。

## 修复方案

### 1. 修正 `.sutu` 返回提交的 dirty 标记

在 `returnCommit` 中引入 `.sutu` board 会话判断：

1. 若当前 linked board 是 `.sutu`，即便 `linkedSession.sourcePath` 存在，也必须继续把 managed snapshot 标为 dirty。
2. 保留非 `.sutu` 桌面 board 的原行为，避免把外部 sidecar board 路径误当成必须重写。

### 2. 返回前在前台活画布上预构建 snapshot

新的顺序改为：

1. 先在当前前台 canvas 上执行 `buildCurrentProjectSnapshot()`。
2. 预构建完成后，再切回 `artboard-browse`。
3. 后台返回提交只负责写盘，不再依赖模式切换后重新挂载的 background canvas 去导出像素。

这一步保证保存内容来自“刚刚编辑过的活画布实例”，而不是来自切模式后新建的空壳画布。

### 3. 删除返回时的 background canvas shell

`App.tsx` 中原先为了后台提交继续挂一个隐藏 `LazyCanvas`。修复后它已经不再承担正确的导出职责，继续存在只会制造混淆，因此直接移除。

## 代码简化（本次顺带）

1. 返回路径从“切模式后构建 snapshot”收敛为“预构建 snapshot 后切模式”，数据依赖更清晰。
2. 保留 `returnCommit` 对 `initialSnapshot` 的支持，使返回提交既能接受前台预构建快照，也能兼容其它调用场景。
3. 新增的保存日志统一使用 `artboard-save-debug` 前缀，便于快速过滤，不与普通 UI/性能日志混在一起。

## 验证结果

- `pnpm typecheck` 通过
- `pnpm test` 通过
- `code-change-verification --profile standard --json` 通过
- 仅保留 file-size guardrail warning，属于既有长文件告警

## 经验沉淀

1. 当真实像素状态驻留在组件实例而不是全局 store 时，任何“先切模式再后台导出”的方案都要优先怀疑导出源是否已经失效。
2. 如果日志已经证明 dirty 集合、写入模式、目标路径都正确，就不要继续在保存队列上打转，应立刻检查“快照内容的来源实例”。
3. “隐藏 background shell 保持功能继续运行”只在该 shell 复用了原有运行时状态时才成立；如果它是重新挂载的新实例，反而会制造更隐蔽的错觉。
4. 异步保存问题不能只看 `saved / failed`，还必须验证“保存进去的内容是否来自正确时刻、正确实例、正确 head”。