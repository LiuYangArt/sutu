# Artboard 数据保存重构方案（阶段 2）

> 状态：方案 v2，已经过一轮评审（Codex `gpt-6.2-astra` 只读评审，结论经人工核对），实施中
>
> 日期：2026-11-22
>
> 审计基线：`4911ed9e` 加上阶段 1 改动。阶段 1 已提交为 `76f1aced`；阶段 2 从 `3dda3a79` 开始实施
>
> 适用范围：Tauri 桌面端和 Web 端的 artboard 模式；涉及 IndexedDB 工作区和 `.sutu` 文件

## 1. 读者与目标

这份文档写给实施重构的工程师。读完后，你应该能按第 8 节的步骤逐个提交，每一步都能单独验证。

重构目标只有一个：**画布内容在切换、保存、退出、崩溃和重新打开后都不丢失，也不回退到旧版本。** 性能目标是不比当前版本差。

验收标准统一为：**重新打开后，逐图层比较像素**。只看缩略图或保存函数的返回值不算通过，因为缩略图来自 GPU 合成图，和图层数据不是同一份。

## 2. 阶段 1 现状

阶段 1 修复用户报告的问题：在两个画布之间切换后，Background 图层的内容丢失。

根因：退出画布时，`buildCurrentProjectSnapshot` 用 `getCanvasLayerBitmapRevision` 判断图层有没有变化。这个 revision 只表示“CPU 位图变了，需要上传到 GPU”。GPU 笔触提交不更新它，所以进入画布时就存在的图层会复用旧 PNG。

阶段 1 已提交（`76f1aced`）。主要改动：

- `buildCurrentProjectSnapshot` 删除按 revision 复用 PNG 的逻辑，每次完整读取。
- 删除 `canvasEntryRevision.ts` 和零修改退出路径。
- 新增 `src/artboard/persistSettlement.ts`。工作区和 `.sutu` 的脏状态分开记录（`workspaceDirtyItemIds` 和 `dirtyManagedItemIds` 等）。保存结束时，只清除“本次写过、并且快照对象没换过”的画布。快照对象是否相同，用引用比较。
- 保存后不再调用 `materializeRuntimeBoard`；`storeMaterialize.ts` 删除 `preserveNavigationState` 分支。
- `.sutu` 的待写 dirty tiles 在多次退出画布之间累积合并，直到显式保存。

阶段 1 用“快照对象引用”代替版本号，只在内存里有效。重启后无法知道哪些画布还没存进 `.sutu`，所以阶段 2 仍需要持久化的版本号。

## 3. 现状与问题

### 3.1 同一份画布内容存了很多份

一个画布的内容目前同时存在于下面这些位置：

| 位置 | 文件 | 作用 |
|---|---|---|
| `managedSnapshots` | `src/stores/artboard.ts` | store 里的快照，保存时写入 IndexedDB |
| `canvasProjectDataCache` | `src/stores/artboard.ts` | store 里的另一份快照，供进入画布时优先使用 |
| `desktopSnapshotCache`、`desktopCanvasProjectCache` | `src/artboard/snapshotCache.ts` | 模块级 LRU，按 `boardPath::itemId` 缓存 |
| IndexedDB `objects` | `src/workspace/repo/artboardWorkspaceRepo.ts` | 工作区持久化，启动时从这里恢复 |
| `.sutu` 文件 | `src-tauri/src/workspace/sutu_file.rs` | 显式保存的文件，图层 PNG 加 tile heads |
| 普通 web draft | `src/stores/file.ts` | 画布编辑期间的自动保存写到这里，但画板恢复不读它 |
| 3 套预览 | `previewUrls`、`persistedPreviewDataUrls`、`displayPreviewCanvases` | 画板缩略图 |

进入画布时按“store 快照 A → store 快照 B → 模块 LRU → IndexedDB”的顺序查找。`storeCanvasNavigation.ts` 里把这套顺序写了两遍（`resolveWarmCanvasProjectData` 和 `resolveProjectData`）。

### 3.2 已确认的问题

下面的问题最初是读代码确认的，第 8 节第（1）步已为每一条写了回归测试（见 `src/artboard/__tests__/artboardPersistRegression.test.ts` 文件头的索引）。第 1～3、7 条已由阶段 1 修复，保留在这里是为了让回归测试覆盖它们。

1. **增量快照复用旧 PNG。** 根因见第 2 节。阶段 1 已修复。
2. **内部保存清掉 `.sutu` 的脏标记。** 阶段 1 已修复。
3. **保存结束时用旧状态覆盖新状态。** 阶段 1 已修复。
4. **`.sutu` 的旧 tile heads 会盖住新的图层 PNG。** 加载时，Rust 先画图层 PNG，再把 `layer_tile_heads` 逐块盖上去（`sutu_file_load.rs:439`）。`write_canvas_snapshot` 只删除已不存在的图层的 tile heads。阶段 1 通过累积 dirty tiles 缓解了这个问题，但只要某次保存写了新 PNG、又没带上某块 tile，旧 head 仍会盖住新内容。
5. **checkpoint 漏掉 tile heads 里的内容。** checkpoint 只复制图层底图的引用（`sutu_checkpoints.rs:410` 附近），不复制 tile heads。底图如果不是最新的，从 checkpoint 恢复会丢掉 tile heads 里的笔触。
6. **恢复 checkpoint 后，再进同一个画布会显示恢复前的内容。** `restoreCurrentBoardCheckpoint` 不作废驻留的画布会话，`canReuseResidentCanvasSession` 只比较 `boardId` 和 `itemId`。
7. **“零修改”退出在正式运行时不会生效。** 阶段 1 已删除这条路径。
8. **删除画布时，先删 IndexedDB 对象，再保存画板。** `deleteBoardItemById` 先调用 `deleteWebManagedObject`，画板记录要等 autosave 才写入。中间崩溃会留下引用已删除对象的画板。
9. **打开 `.sutu` 会覆盖 IndexedDB。** `openBoardFromPath` 调用 `importDesktopBoardRuntimeToWorkspace`，直接把文件内容写进 IndexedDB，覆盖同一画板未存进文件的改动。
10. **在画布里直接关闭应用，最后的改动可能没存。** `flushArtboardForExit` 调用 `returnToBoard()`，它在后台捕获快照之前就返回 `true`。随后 `saveCurrentBoard` 保存的是旧快照，窗口接着被销毁（`appExitPersistence.ts:23`、`App.tsx:674`）。后台捕获完成后排队的那次保存不会被等待。
11. **画布还没加载完就退出，会把空白内容存成新版本。** 进入画布先挂空壳，下一帧才加载图层。`returnToBoardAction` 不检查 `canvasEntryState`，工具栏的返回按钮在加载中和加载失败时都能点。这时捕获到的是空白或部分图层，并会写进工作区。
12. **画布编辑期间崩溃，进入画布后的改动全部丢失。** 编辑期间的自动保存写进普通 web draft（`App.tsx` 中 `isCanvasDocumentMode` 包含 `artboard-inline-edit`）。启动时先恢复画板（`App.tsx:514`），画板成功恢复后不再读取 web draft。
13. **内部保存会清空 `sutuSession`。** `persistCurrentBoardStateNow` 结束时无条件执行 `sutuSession: exportedSutuSession`。内部保存时这个值是 `null`。
14. **PNG 用 `number[]` 存储，并且到处深拷贝。** 一个字节占一个 JS number。`cloneProjectSnapshot` 在 store、LRU、IndexedDB 读写时都会调用。内存增幅未实测。
15. **底层保存函数失败时只返回 `false`。** 上层有重试，退出时会把 `false` 转成错误（`appExitPersistence.ts:34`），但普通 autosave 失败时用户看不到。

### 3.3 疑似问题（需要测试确认）

- Web 端在画布编辑模式下关闭标签页，`beforeunload` 和 `pagehide` 走 `flushWebDraftNow`，不等待完成，也不写画板。
- 多个 Web 标签页打开同一画板时，都会按同一个 `boardId` 覆盖 IndexedDB 记录。桌面端是否会出现多窗口同时写，需要确认。
- 退出画布时，预览图在等待笔触结束、固定浮动选区之前就生成了（`storeCanvasNavigation.ts:537`）。预览和图层数据可能不是同一时刻。
- 调整画布尺寸后，`pendingResizeSync` 记录锚点，像素异步改变。尺寸调整还没完成就退出或保存，位置可能按中心锚点计算（`runtimeSnapshot.ts:17`）。
- 图层加载器遇到没有字节数据的图层，会去请求 `/layer/<id>`，失败后只打 warn（`useGlobalExportsLayerLoader.ts:288`）。

## 4. 设计原则

下面几条规则是新结构必须满足的不变量。代码评审和测试都按它们检查。

1. **一个画布在内存里只有一份内容。** 内容放在 `CanvasContentRegistry` 里，其他地方只持有引用或从它派生。
2. **内容只追加新版本，不原地修改。** 每次产生新快照，版本号加 1。快照创建后由 registry 独占，其他代码不得修改其中的字节。
3. **脏状态由版本号计算，不单独存标记。** 对存储目标 `T`，画布是脏的，当且仅当 `version > persisted[T]`。画板文档本身也有版本号，规则相同。
4. **保存只能把 `persisted[T]` 往前推。** 保存任务开始时记下要写的版本，成功后把 `persisted[T]` 设成 `max(当前值, 已写版本)`。保存任务不修改内容，也不修改其他状态。
5. **只有加载类操作能整体替换内存状态。** 加载类操作包括新建画板、打开文件、启动恢复和恢复 checkpoint。替换前必须先完成当前画板的捕获和工作区保存，再作废驻留的画布会话。
6. **内存里的内容只有在已写入工作区之后才能卸载。** 即 `persisted.workspace >= version`。
7. **只从已就绪的画布捕获。** `canvasEntryState` 不是 `ready` 时，不产生新版本，保留原快照。
8. **捕获完成之前，不报告“已切回画板并保存”。** 关闭应用、切换画板、显式保存都必须先等待正在进行的捕获，再等待对应的写入。
9. **一个工作区副本同时只有一个写者。** 写入时核对预期版本，不一致就停止写入并报错。
10. **失败必须可见。** 保存失败要更新画布的同步状态并抛出错误，不能只打日志。

## 5. 目标架构

### 5.1 数据流

```text
GPU 画布 ──捕获（退出、空闲、显式保存、关闭）──▶ CanvasContentRegistry（唯一内存副本，带版本号）
                                                     │
                                   ┌─────────────────┼──────────────────┐
                                   ▼                 ▼                  ▼
                           进入画布时读取    PersistScheduler        预览派生
                                             │            │
                                             ▼            ▼
                                     workspace 目标   sutu 目标
                                     （IndexedDB）   （.sutu，仅显式保存）
```

工作区（IndexedDB）仍然是两个平台的工作副本。`.sutu` 只在显式保存时写入。应用同时只打开一个 `.sutu`。

### 5.2 快照类型和所有权

`CanvasSnapshot` 复用 `ProjectDataV2` 的结构，增加下面的约束：

- 所有二进制字段统一为 `Uint8Array`。由 `normalizeSnapshot()` 在入库时转换一次。
- 每个 raster 图层的内容是三种状态之一：`bytes`（有 PNG）、`empty`（明确为全透明）、`failed`（读取失败）。Rust 对全透明图层合法地不返回 PNG（`sutu_file_load.rs:809`），所以“没有字节”不等于出错。快照里出现 `failed` 时，不得提交成新版本。
- 快照入库后由 registry 独占。用 `ReadonlyArray` 等只读类型约束普通结构，开发模式下对普通对象调用 `Object.freeze`。`Uint8Array` 无法冻结（`Object.freeze(new Uint8Array([1]))` 会抛 `TypeError`），只靠所有权约定和代码评审保证不修改。

Tauri `invoke` 用 JSON 传参，`Uint8Array` 会被序列化成 `{"0":..}` 对象。发给 Rust 之前必须经过 `toIpcProjectData()` 转回 `number[]`。IPC 请求类型里禁止出现 `Uint8Array`，用 TypeScript 类型保证。

IndexedDB 能直接存 `Uint8Array`。读取旧记录时，`normalizeSnapshot()` 把 `number[]` 转成 `Uint8Array`，不需要升级数据库版本。

### 5.3 CanvasContentRegistry

新文件：`src/artboard/content/canvasContentRegistry.ts`。它是模块级对象，不放进 zustand。快照很大，放进 store 后，任何一次 `set()` 都可能把它换成旧引用，第 3.2 节第 3 条就是这样出的问题。

```ts
type PersistTarget = 'workspace' | 'sutu';

interface CanvasContentEntry {
  readonly itemId: string;
  readonly version: number;
  readonly snapshot: CanvasSnapshot | null; // null 表示已卸载，需要从工作区读回
  readonly persisted: Readonly<Record<PersistTarget, number>>;
}

interface BoardMetaEntry {
  readonly version: number; // 画板文档（items、transform、viewport、增删画布）的版本
  readonly persisted: Readonly<Record<PersistTarget, number>>;
}

interface CanvasContentRegistry {
  loadBoard(args: LoadedBoardContent): void; // 加载类操作专用，整体替换
  commitSnapshot(itemId: string, snapshot: CanvasSnapshot): number; // 返回新版本号
  bumpBoardMeta(): number;
  removeItem(itemId: string): void; // 工作区确认删除前保留删除记录
  get(itemId: string): CanvasContentEntry | null;
  collectDirty(target: PersistTarget): DirtySet; // itemId、版本、快照引用和画板版本
  markPersisted(target: PersistTarget, written: WrittenVersions): void;
  evictClean(keep: number): void;
  subscribe(listener: () => void): () => void;
}
```

版本号用一个全局递增计数器。初始值取工作区里已存版本的最大值加 1，保证重启后不会倒退。版本号要持久化，因为第 5.9 节的打开规则需要在重启后判断哪些改动还没存进 `.sutu`。

删除记录只对 workspace 目标有意义。Rust 保存 `.sutu` 时已按画板的完整条目清单删除缺失的画布（`sutu_file.rs:195`），sutu 目标不需要删除记录。

### 5.4 Zustand store 保留的字段

`useArtboardStore` 只保留界面状态和小数据：

| 保留 | 删除或迁移 |
|---|---|
| `appMode`、`currentBoard`、`currentBoardPath`、`selectedItemId`、`linkedSession` | `managedSnapshots`、`canvasProjectDataCache` → registry |
| `canvasEntryState`、`canvasHydrationSessionId`、`canvasHydrationError` | `workspaceDirtyItemIds`、`dirtyManagedItemIds`、`dirtyPreviewItemIds` → 由版本号计算 |
| `displayPreviewCanvases`（退出画布到捕获完成之间的临时预览） | `pendingDirtyTilesByItem`、`pendingDirtyTilePayloadsByItem` → 删除，见 5.8 |
| `previewUrls`（从 registry 派生，按版本更新） | `persistedPreviewDataUrls` → 和 `previewUrls` 合并 |
| `itemSyncStatuses`、`isSaving`、`isLoading`、`sutuSession` | `dirtyOwnershipGenerations` → 删除 |

`currentBoard` 的修改（移动、缩放、改名、增删画布）都要调用 `registry.bumpBoardMeta()`。`sutuSession` 只由 sutu 目标的保存结果和加载类操作更新，workspace 保存不碰它（修复第 3.2 节第 13 条）。

### 5.5 捕获

所有从 GPU 画布生成快照的地方共用一个函数 `captureCanvas(itemId)`。调用时机有 4 个：退出画布、编辑中的空闲时段、显式保存、关闭应用。

捕获的前置条件和顺序：

1. `canvasEntryState === 'ready'`，否则直接返回“未捕获”，保留原快照。
2. 等待当前笔触结束、固定浮动选区、完成 `pendingResizeSync` 对应的像素调整。拖动中的浮动选区会让空闲捕获延后，不强行固定。
3. 在同一时刻读取图层像素、合成预览、画布尺寸和位置变化。
4. 校验每个图层是 `bytes` 或 `empty`。有 `failed` 就抛错。
5. 调用 `registry.commitSnapshot`，同时把尺寸和位置变化写进 `currentBoard`（触发 `bumpBoardMeta`）。

捕获期间持有 capture lease（沿用 `returnRuntime.ts`）。lease 改为可等待的公开接口 `waitForPendingCapture()`，供关闭应用、切换画板和显式保存使用。

**退出画布：** 先切回画板界面，用 GPU 合成图设置临时预览，然后在后台执行 `captureCanvas`。捕获成功后记录驻留会话对应的版本，清除临时预览，请求 workspace 保存。捕获失败时，画布同步状态设为 `unsynced`，并保留驻留会话，让用户重新进入时仍能看到 GPU 上的内容，不能只留一张预览图。

**编辑中的空闲捕获（修复第 3.2 节第 12 条）：** 在画布里编辑时，笔触结束后空闲 2 s、并且距离上次捕获至少 30 s，就执行一次 `captureCanvas` 并请求 workspace 保存。这样崩溃后最多丢失最近 30 s 的改动。artboard 模式下不再写普通 web draft。完整读取所有图层的开销较大，所以 5.10 的图层内容版本从可选改为这一项的配套优化，实施顺序见第 8 节。

### 5.6 进入画布

只保留一个查找函数 `resolveCanvasSnapshot(itemId)`：

1. `registry.get(itemId)?.snapshot` 存在，直接使用。
2. 否则从工作区读取，读到后放回 registry。这一步不改版本号。
3. 都没有，抛出错误，进入 `failed` 状态。

驻留会话复用的条件增加一项：`residentSession.contentVersion === registry.get(itemId).version`。加载类操作会改变版本，驻留会话因此自动失效（修复第 3.2 节第 6 条）。加载类操作仍要显式调用 `invalidateResidentCanvasSession`。

挂载前按 5.2 的三种状态检查快照。`empty` 图层不交给加载器；`bytes` 缺失但没有标为 `empty` 时直接抛错，不请求 `/layer/<id>`。

### 5.7 保存调度

新文件：`src/artboard/persist/persistScheduler.ts`。它替换 `persistQueue.ts`、`storeAutosave.ts` 和阶段 1 的 `persistSettlement.ts`。

每个目标一个串行队列，同一目标的请求合并。任务执行流程：

```text
1. dirty = registry.collectDirty(target)   // 执行时读取，不在入队时读取
2. 写入目标存储（一个事务）
3. registry.markPersisted(target, dirty.versions)
4. 更新这些画布的同步状态
```

写入期间如果有新的 `commitSnapshot`，新版本号大于 `dirty` 里记录的版本，写完后它仍然是脏的，下一次任务会写它。

**workspace 目标：**

- 触发：捕获完成、画板修改后防抖 400 ms；关闭应用时立即执行并等待完成。
- 一个 IndexedDB 事务里写入画板记录、脏画布的对象和待删除画布的删除操作（修复第 3.2 节第 8 条）。
- 画板记录增加 `writerRevision`。写入前在同一事务里读出并核对，和内存里记录的值不一致说明有另一个写者，停止写入并报错（不变量 9）。
- 画板记录增加 `sync` 字段，保存 `sutuPath`、`sutuCommitId`、画板版本，以及每个画布的 `version` 和 `persisted.sutu`。

**sutu 目标：**

- 只由显式保存触发（Ctrl+S、另存为、工具栏按钮）。
- 先 `waitForPendingCapture()`。如果当前在画布里，再执行一次 `captureCanvas`。
- 目标路径和上次不同时（另存为、首次保存），把所有画布和画板的 `persisted.sutu` 视为 0，全部写入。
- 被卸载的画布从工作区读回。根据不变量 6，工作区里一定有这个版本。
- 写入成功后，用返回的 commit id 更新 `sutuCommitId`，再执行一次 workspace 保存，把同步记录存进画板记录。
- 恢复 checkpoint 视为一次新编辑：所有画布和画板的 `persisted.sutu` 置 0，直到下次显式保存才和文件同步。

**关闭应用（修复第 3.2 节第 10 条）：**

1. 如果在画布里，执行 `captureCanvas`（不走后台退出流程）。
2. `waitForPendingCapture()`。
3. 执行 workspace 保存并等待完成。
4. 成功后才销毁窗口；失败时沿用现有做法，取消退出并显示错误。

### 5.8 `.sutu` 写入

阶段 2 停止从前端发送 dirty tiles，图层 PNG 成为 `.sutu` 里的内容来源：

- 前端：`buildSutuBoardSaveRequest` 不再填 `dirtyTilesByItem` 和 `dirtyTilePayloadsByItem`。脏画布的每个 raster 图层都带完整 PNG 或明确的 `empty` 标记。
- Rust：`write_canvas_snapshot` 只清除**收到了完整新像素（PNG 或明确为空）的图层**的 tile heads。旧格式请求里没带 PNG 的图层，继续沿用旧底图和 tile heads，不清除。否则会出现：第一次只提交 A 块，第二次只提交 B 块，第二次清空全部 heads 后 A 块回退。
- Rust：提交记录按实际写入分类。现在没有 tile 的 `'dirty'` 保存即使写了 PNG，也会被标成 `metadata_only`（`sutu_file.rs:271`），需要改成 `full_snapshot` 或新增类别。
- Rust：创建 checkpoint 时，如果画布还有残留的 tile heads，先把它们合成进底图，再复制引用（修复第 3.2 节第 5 条）。
- 历史 tile 由 `commit_changed_tiles` 单独引用，按现有策略裁剪；崩溃恢复指向 `last_good` commit，不逐块重放。停止发送 tile 不影响这两部分。
- Rust 端暂时保留 dirty tile 的解析和写入代码，保证旧前端和测试仍能运行。

性能影响未确认。现有 `pnpm benchmark:workspace` 直接构造 tile 请求，不经过前端 IPC（`sutu_workspace_benchmark.rs:271`），不能证明新路径够快。第 8 节第 4 步增加一个“相同改动、完整 PNG、零 tile”的场景，对比端到端耗时、传输量和重新打开后的像素。

### 5.9 加载类操作

新建画板、打开 `.sutu`、启动恢复和恢复 checkpoint，都按同一个顺序执行：

1. `waitForPendingCapture()`。如果在画布里，先执行 `captureCanvas`。
2. 执行当前画板的 workspace 保存并等待完成。不能直接取消，否则会丢掉旧画板最后一次改动。
3. 作废驻留会话和 return runtime（`invalidateResidentCanvasSession`、`invalidateReturnRuntime`）。
4. 调用 `registry.loadBoard()` 整体替换。
5. 调用 `materializeRuntimeBoard` 替换 store。

**打开 `.sutu` 时选择内容来源。** 由程序按下面的规则决定，不询问用户：

1. 读取文件时，在同一个读取事务里同时拿到画板内容和当前 commit id。现在打开路径传的是 `acquireSession: false`，拿不到 commit id（`persistence.ts:472`），需要改。
2. 工作区里没有这个画板：用文件内容。
3. 工作区里有这个画板，而且文件的 commit id 等于工作区记录的 `sutuCommitId`：文件在上次同步后没被改过，使用工作区内容，保留没存进文件的改动。路径相同也要核对 commit id，因为文件可能被替换过。
4. 其他情况（commit id 不同、缺失，或者 sutu 写入成功但工作区同步记录还没写成）：用文件内容，但**先把旧的工作区副本另存为备份记录**，不直接删除。备份记录按 `boardId` 只保留最近一份，并写一条 `console.warn`。

commit id 每次成功保存都会重新生成（`sutu_sessions.rs:162`），即使只写了画板信息。它标识“哪一次保存”，不是内容哈希。规则 3 只需要判断“文件在我们上次保存之后有没有被别人写过”，所以够用。

切换到另一个 `.sutu` 时，当前画板没存进文件的改动留在工作区里。以后再打开原来的文件，按规则 3 恢复。

### 5.10 图层内容版本

完整读取所有图层的开销较大。5.5 的空闲捕获会频繁触发，所以需要图层内容版本来跳过没变的图层：

- 在 Canvas 运行时增加 `layerContentVersion`，和现有的 GPU 上传 revision 分开。
- 新增唯一入口 `markLayerContentChanged(layerId)`。所有写像素的地方都调用它：当前所有 `markLayerDirty` 调用点、所有 `trackCanvasDirtyTiles` 调用点、撤销和重做、图层加载。
- 捕获时，`layerContentVersion` 和上次捕获相同的图层，直接复用上一版快照里的 PNG。
- 用一个测试列出所有写像素的入口，新增入口时测试必须跟着更新。

不能用下面两种做法代替：

- 在 GPU 落笔时更新现有 revision：`GpuCanvasRenderer.syncLayerFromCanvas` 会用 CPU 画布覆盖 GPU 上的新像素。
- 用 dirty tiles 判断：`useDocumentStore.setDirty(false)` 会清空 dirty tiles。

## 6. 错误处理

- 保存任务失败：同步状态设为 `unsynced` 并记录错误信息，然后让任务的 Promise 以错误结束。调度器按 1 s、2 s、4 s 重试 workspace 目标，最多 5 次。sutu 目标不自动重试，由用户再次保存。
- 失败的画布保持脏状态，因为 `persisted` 没有前进。
- 捕获失败：保留原快照和驻留会话，同步状态设为 `unsynced`。
- 关闭应用时捕获或保存失败：取消退出并显示错误。
- 删除现有的 `persistBoardStateWithRetry` 和 `retainReturnRetry`，统一由调度器重试。

## 7. 模块变更

**新增：**

- `src/artboard/content/canvasContentRegistry.ts`
- `src/artboard/content/snapshotCodec.ts`：`normalizeSnapshot`、`toIpcProjectData`、图层三态校验
- `src/artboard/content/captureCanvas.ts`：5.5 的统一捕获入口
- `src/artboard/persist/persistScheduler.ts`
- `src/artboard/persist/workspaceTarget.ts`、`src/artboard/persist/sutuTarget.ts`
- `src/artboard/navigation/enterCanvas.ts`、`src/artboard/navigation/returnToBoard.ts`：从 `storeCanvasNavigation.ts` 拆出

**删除：**

- `src/artboard/snapshotCache.ts`
- `src/artboard/persistQueue.ts`、`src/artboard/storeAutosave.ts`
- `src/artboard/persistSettlement.ts`（阶段 1 新增，被调度器替代）
- `src/artboard/desktopSaveOptions.ts`、`src/artboard/webRuntimeSave.ts`
- `src/artboard/storeCanvasNavigation.ts`（拆分后删除）
- `src/appExitSaveWait.ts`（被 `waitForPendingCapture` 和调度器的等待接口替代）

**修改：**

- `src/stores/artboard.ts`：按 5.4 删字段；保存、删除、加载改为调用 registry 和调度器。目标是降到 600 行以内。
- `src/artboard/types.ts`：删除不再使用的类型。
- `src/artboard/storeMaterialize.ts`：只给加载类操作使用。
- `src/artboard/returnRuntime.ts`：公开 `waitForPendingCapture`。
- `src/artboard/residentCanvasSession.ts`：增加 `contentVersion`。
- `src/artboard/canvasEntry.ts`、`src/artboard/linkedCanvasSession.ts`：使用 `resolveCanvasSnapshot`，挂载前按三态校验。
- `src/artboard/projectBridge.ts`：`buildCurrentProjectSnapshot` 返回三态图层并规范化。
- `src/artboard/persistence.ts`、`src/artboard/sutuSavePayload.ts`：使用 `toIpcProjectData`；不再发送 dirty tiles；打开文件时取得 commit id。
- `src/workspace/repo/artboardWorkspaceRepo.ts`：画板记录增加 `writerRevision` 和 `sync`；删除操作并入保存事务；备份记录。
- `src/appExitPersistence.ts`、`src/App.tsx`：关闭流程按 5.7；artboard 模式下停用普通 web draft 自动保存；Web 端隐藏页面时补写 workspace。
- `src/components/Toolbar/index.tsx`：画布未就绪时禁用返回按钮（不变量 7 仍在 store 层兜底）。
- `src/components/Canvas/`：增加 `layerContentVersion` 和 `markLayerContentChanged`。
- `src-tauri/src/workspace/sutu_file.rs`：按图层清除 tile heads；按实际写入分类提交记录。
- `src-tauri/src/workspace/sutu_checkpoints.rs`：创建 checkpoint 前合成残留 tile heads。
- `src-tauri/src/workspace/sutu_file_load.rs`、相关命令：读取画板时一并返回 commit id。
- `docs/architecture.md`：更新 artboard 数据流一节。

## 8. 实施步骤

每一步单独提交，提交前运行 `pnpm verify:quick` 和该步列出的测试。改动 `src-tauri/` 的步骤加跑 `cargo check --manifest-path src-tauri/Cargo.toml --lib` 和相关 Rust 测试。全部完成后运行一次 `pnpm verify:strict`。

每一步的验收都以“重新打开后逐图层比较像素”为准。

**（1）固定回归测试**

阶段 1 已单独提交（`76f1aced`），这一步不再包含它。为第 3.2 节每一条写一个回归测试；当前还没修的条目先标为 `it.fails` 或 `skip`，并注明对应的步骤编号。增加一个测试辅助函数：保存、模拟重启、重新加载，然后逐图层比较像素。

**（2）快照编解码和 registry**

新增 `snapshotCodec.ts` 和 `canvasContentRegistry.ts`，只写单元测试，不接入业务代码。

验证：版本递增；`collectDirty` 和 `markPersisted` 的组合；写入期间提交新版本，写完后仍是脏的；旧 `number[]` 数据能正确转换；图层三态。

**（3）工作区路径整体切换**

一次接通完整的工作区路径：新建或恢复画板 → 进入画布 → 捕获 → workspace 保存 → 重启。包括 `captureCanvas`、`resolveCanvasSnapshot`、workspace 目标、驻留会话版本检查、删除并入事务、`writerRevision`。旧的 `managedSnapshots` 等字段在这一步改为从 registry 派生的只读视图，`.sutu` 保存暂时通过这个视图继续工作。

这一步不能再拆。只改导航、不改保存时，旧保存仍读 `managedSnapshots`，新建和恢复也仍写旧表，无法单独验收。

验证：第 3.2 节第 1、3、6、8、11 条的回归测试转为通过；保存进行中退出另一个画布，两个画布都保存成功；保存失败后画布仍是脏的，重试后成功。

**（4）sutu 保存**

sutu 目标改用版本号；前端停止发送 dirty tiles；Rust 按图层清除 tile heads、按实际写入分类提交记录、创建 checkpoint 前合成 tile heads；打开文件时取得 commit id；同步记录存进画板记录。

验证：第 2、4、5、13 条转为通过；Rust 测试“先写 tile heads，再写新 PNG，加载结果是新 PNG”和“旧格式请求不带 PNG 时保留 heads”；另存为写入全部画布；重启后未存进 `.sutu` 的画布仍标为未保存；benchmark 增加“完整 PNG、零 tile”场景并记录结果。

**（5）加载类操作和打开规则**

新建、打开、启动恢复和 checkpoint 恢复统一按 5.9 的顺序执行；实现打开 `.sutu` 的 4 条规则和备份记录。

验证：第 9 条转为通过；打开规则每条一个测试，包括“工作区有未同步改动、文件未被改过”“文件在别处被改过”“sutu 写入成功但工作区同步记录未写成”。

**（6）关闭、崩溃和空闲捕获**

按 5.7 改造关闭流程；增加编辑中的空闲捕获，停用 artboard 模式下的普通 web draft；增加 `layerContentVersion`（5.10）；Web 端隐藏页面时补写 workspace。

验证：第 10、12 条转为通过；正常关闭和强制结束进程分别测试，强制结束后以最近一次完成的事务为准；空闲捕获对笔触延迟没有可感知的影响（按项目 `< 12ms` 输入延迟目标检查）。

**（7）删除旧缓存和清理**

删除 `managedSnapshots` 等派生视图、`snapshotCache.ts`、`persistSettlement.ts` 和其他死代码；更新 `docs/architecture.md`；检查 `src/stores/artboard.ts` 的行数和职责。

## 9. 测试与性能验证

**自动化测试：**

- 单元测试放在 `src/artboard/__tests__/`，Rust 测试放在 `src-tauri/src/workspace/sutu_file_tests.rs`。
- 第 3.2 节每一条至少有一个回归测试，测试名里写明问题编号。
- 跨端数据结构有改动（IndexedDB 画板记录、`.sutu` 请求和返回），按项目规范补 roundtrip 测试。
- 补一个用例：用非中心锚点调整画布尺寸后立即保存，重新打开后尺寸、位置和像素一致。

**桌面端手动验证：**

1. 建两个画布，在 A 的 Background 上画，退出；进 B 画，退出；再进 A。A 的内容完整。
2. 在 A 里画完直接按 Ctrl+S，关闭应用，用“打开文件”重新打开 `.sutu`。内容完整。
3. 保存 `.sutu`，再画，再保存，恢复第一个 checkpoint，进入画布。显示 checkpoint 的内容。
4. 在画布里画完直接关闭应用，重新启动。内容完整。
5. 在画布里画了 1 分钟后，用任务管理器结束进程，重新启动。最多丢失最近 30 s 的改动。
6. 进入一个大画布，在加载完成前点返回。画布内容不变。

**性能对比：**

- 退出和进入画布：`scripts/artboard-navigation-benchmark.mjs`，阈值见 `scripts/artboard-navigation-thresholds.json`。
- `.sutu` 保存：`pnpm benchmark:workspace`，加上第 8 节第 4 步新增的场景。
- 内存：在一个包含 10 个 4K 画布的画板里，用 DevTools 记录 JS 堆大小，对比 `number[]` 和 `Uint8Array`。

所有数据都和改动前的基线对比，结果写进这份文档的附录。

## 10. 风险

- **IPC 序列化出错。** 某处忘了调用 `toIpcProjectData`，Rust 会收到错误的数据。对策：IPC 请求类型禁止 `Uint8Array`；Rust 端对图层字节做 PNG 头校验，不合法就返回错误。
- **`.sutu` 保存变慢。** 停用 tile 增量写入后，大画布的写入量增加。对策：第 4 步先跑 benchmark，超过阈值再决定是否恢复 tile 写入。
- **空闲捕获影响绘画手感。** GPU 读回和 PNG 编码会占用主线程。对策：只在空闲时触发，配合图层内容版本只读变化的图层；第 6 步检查输入延迟。
- **版本号迁移。** 旧工作区没有版本数据。对策：加载旧数据时把所有画布设为 `version = 1`、`persisted.workspace = 1`、`persisted.sutu = 0`。第一次 Ctrl+S 会写入全部画布，结果正确，只是慢一些。
- **改动面大。** 涉及 `stores/artboard.ts`（约 1000 行）和 `storeCanvasNavigation.ts`（约 740 行）。对策：按第 8 节分步提交；第 3 步是最大的一步，提交前必须跑完第 9 节的手动验证 1、4、6。

## 11. 不在本次范围内

- 修复已经损坏的历史数据。阶段 1 之前保存的画布，图层 PNG 可能是旧的，但 `flattenedPngBytes` 是正确的合成图。单图层画布可以完整恢复，多图层画布只能恢复成一张合并图。需要的话另做一个修复工具。
- 二进制 IPC。
- 关闭应用时提示“`.sutu` 有未保存改动”。
- iPad 端。

## 12. 开放问题

1. **桌面端的工作副本放在哪里？** 现在是 IndexedDB 加显式保存 `.sutu`。另一种做法是桌面端直接自动保存到 `.sutu`。建议阶段 2 保持现状。
2. ~~打开 `.sutu` 时，工作区里有同一画板的未同步改动，怎么处理？~~ 已决定：不询问用户，由程序按 5.9 的规则自动选择。
3. **`.sutu` 的 tile 增量写入是否彻底删除？** 建议阶段 2 只停用前端发送，Rust 代码保留到 benchmark 结果出来后再决定。
4. **是否要做历史数据修复工具？** 见第 11 节。
5. **空闲捕获的时间参数。** 文档暂定“空闲 2 s、间隔至少 30 s”。需要在第 6 步按实际开销调整。

## 附录 A：评审记录

2026-11-22，Codex（`helius/codex/gpt-6.2-astra`，只读）评审 v1。下面是处理结果。

**采纳：**

- 打开 `.sutu` 的规则：读取时同时拿 commit id；路径相同也核对；无法判断时保留工作区备份。
- 关闭、切换画板、显式保存都要等待后台捕获（新增第 3.2 节第 10 条）。
- 只从已就绪的画布捕获；图层区分有内容、明确为空和读取失败（新增第 3.2 节第 11 条）。
- 按图层清除 tile heads，不按画布整体清除；创建 checkpoint 前合成残留 heads；按实际写入分类提交记录。
- 单写者约束（`writerRevision`）；workspace 保存不清空 `sutuSession`（新增第 3.2 节第 13 条）。
- 编辑中的崩溃恢复：增加空闲捕获（新增第 3.2 节第 12 条）。
- 像素、尺寸、位置和预览在同一时刻捕获。
- 画板本身也有版本；恢复 checkpoint 视为新编辑；sutu 目标不需要删除记录。
- benchmark 增加“完整 PNG、零 tile”场景。
- `Uint8Array` 不能冻结，改为所有权约定。
- 实施步骤重排：先固定回归测试，再整体切换工作区路径，以重新打开后的分层像素验收。

**未采纳：**

- “沿用阶段 1 按快照引用结算，不引入全局版本计数器”。快照引用只在内存里有效，打开 `.sutu` 的规则需要在重启后知道哪些画布还没同步，所以仍使用持久化的版本号。

## 附录 B：第 4 步 benchmark

2026-11-22，`pnpm benchmark:workspace`（release 构建），提交 `fdf0e6de`。场景：一个 4096×4096 画布、4 个图层、每次保存改动 1024 个 tile，各重复 4 次。两种写法改动相同。

| 场景 | 保存 p50 | 保存 p95 | 重新读取画布 | 文件大小 |
|---|---|---|---|---|
| `dirty_tiles_transport_1024`（旧：只发 tile） | 515 ms | 518 ms | 2948 ms | 100 MB |
| `full_png_zero_tiles_1024`（新：完整 PNG，零 tile） | 210 ms | 634 ms | 131 ms | 197 MB（其中 98 MB 为 freelist） |

说明：

- 这是 Rust 端耗时，直接调用 `save_sutu_board`，不含 IPC。
- 新写法 p50 更快，但 p95 更慢（634 ms 对 518 ms），因为每次都要写入完整的底图 blob。
- 新写法每次保存约 98 MB 图层 PNG（测试图案压缩率低）。JSON IPC 用 `number[]` 传输，约为字节数的 4 倍。和第 3 步相比 IPC 传输量没有增加：当时前端对脏画布已经发送完整 PNG，同时附带 tile，这一步只去掉了 tile 部分。和阶段 2 之前的基线相比没有测量。
- 第 10 节规定，根据 benchmark 决定是否恢复 tile 写入。现在缺少端到端数据，这个决定留给用户。
- 重新读取变快，因为不再需要把 tile heads 合成到底图上。
- 文件变大，因为被替换的底图 blob 释放后进入 freelist（后续写入可复用）。这次运行中提交后维护没有回收它们，是否需要调整维护阈值未评估。
- 重新读取后，图层 PNG 与最后一次保存逐字节相同（benchmark 内校验）。
- 端到端耗时（前端打包、IPC、Rust）尚未测量，需要在桌面端用 `[artboard perf] sutu save roundtrip` 日志确认。
