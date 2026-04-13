# Artboard / Canvas 切换延迟优化方案

> 日期：2026-04-13  
> 状态：Draft v1，待确认  
> 范围：只定义优化目标、瓶颈判断、分阶段改造方案与验收标准；本轮先不实现代码。

---

## 1. 背景

当前 `artboard` 已经具备基本工作流，但用户在以下几个关键时刻会明显感到“卡一下”：

- 软件启动并恢复到 `artboard`
- 从 `artboard` 进入 `canvas`
- 从 `canvas` 退出并返回 `artboard`

用户的直觉是正确的：

> `artboard` 本身应该是一个很轻的编排层，理论上应当几乎立刻可见；真正重的数据应当在界面出现之后异步补齐，而不是阻塞切换。

本方案的目标不是做一些零散小优化，而是把现有链路从“同步阻塞式切换”改成“壳先出现、内容后补齐”的两阶段加载模型。

---

## 2. 现状判断

## 2.1 当前慢的不只是 `.sutuboard` JSON

现有体感延迟并不主要来自 `.sutuboard` 文件本身。

桌面端打开 artboard 时，当前实现会在读取 board JSON 后，继续为每个 managed item 执行真实项目加载：

```ts
const snapshot = await loadProjectSnapshotFromDesktopPath(absolutePath);
```

对应位置：

- `src/artboard/persistence.ts` `loadDesktopBoardRuntime()`

这意味着“打开 artboard”实际上是：

1. 读 `.sutuboard`
2. 遍历所有 item
3. 对每个 item 再读一次 `.ora/.psd` 项目快照
4. 把完整 `ProjectDataV2` 放进内存 `managedSnapshots`
5. 处理 preview fallback

所以当前 artboard 在桌面端不是轻量目录页，而更像“预先把所有子画布都完整打开了一遍”。

---

## 2.2 当前进入 canvas 是同步等待“完整恢复”

进入 canvas 的核心路径是：

```ts
await loadProjectSnapshotIntoDocument(projectData, { ... });
```

而 `loadProjectSnapshotIntoDocument()` 内部会做：

```ts
await new Promise<void>((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
);
await new Promise<void>((resolve) => setTimeout(resolve, 60));
await loadLayerImages(...)
```

对应位置：

- `src/stores/artboard.ts` `enterSelectedCanvas()`
- `src/artboard/projectBridge.ts` `loadProjectSnapshotIntoDocument()`

这说明当前并不是“先切到 canvas，再慢慢补图层”，而是：

1. 先切模式到 `canvas-edit`
2. 但用户必须等待文档尺寸、图层状态、图像像素全部恢复完成
3. 等恢复完，canvas 才真正进入可用状态

这会直接把所有图层像素恢复成本暴露到点击响应时间上。

---

## 2.3 当前返回 artboard 会同步构建完整项目快照

从 canvas 返回 artboard 时，当前路径会先执行：

```ts
const snapshot = await buildCurrentProjectSnapshot({
  includeThumbnail: true,
  includeFlattenedImage: false,
});
```

随后还会在桌面端直接保存：

```ts
await saveProjectSnapshotToTarget({ ... })
```

对应位置：

- `src/stores/artboard.ts` `returnToBoard()`
- `src/artboard/projectBridge.ts` `buildCurrentProjectSnapshot()`

这里的成本包括：

1. 导出所有 raster layer 图像字节
2. 构建完整 `ProjectDataV2`
3. 生成 thumbnail
4. 写回目标文件
5. 更新 board item preview 与内存 snapshot

因此即便“没有任何改动”，只要当前逻辑没有做 fast-path，返回 artboard 依然会走一次昂贵的同步收尾。

---

## 2.4 当前不是“完全没有缓存”，而是“缓存没有用于关键快路径”

用户的问题是：

> 既然直接返回 artboard 也慢，是不是说明根本没有缓存机制？

结论：不是完全没有缓存，但现有缓存机制没有形成真正的快路径。

当前已有的缓存/驻留包括：

- `previewUrls`：artboard item 预览图 data URL 缓存在前端 store 中
- `managedSnapshots`：已打开 board 的 managed item 项目快照缓存在前端 store 中
- 桌面端 `.artboard/previews/*.txt`：preview 持久化文件

但这些缓存没有解决关键路径问题，原因有三点：

### 1. 启动恢复时仍然全量加载所有 snapshot

也就是说，虽然内存里最终会有 `managedSnapshots`，但这些缓存是通过“启动时先把重活都做完”换来的，首屏体感仍然慢。

### 2. 进入 canvas 时，桌面端优先从磁盘重新加载项目

当前桌面端 `enterSelectedCanvas()` 在有 `sourcePath` 时优先走：

```ts
projectData = await loadProjectSnapshotFromDesktopPath(sourcePath);
```

而不是优先吃已经存在于内存的 `managedSnapshots[item.id]`。

这意味着即便 artboard 已经打开过、数据已在内存里，进入 canvas 仍可能重复走一次磁盘读取与恢复。

### 3. 返回 artboard 没有“未改动快速返回”分支

当前 `returnToBoard()` 会无条件构建 snapshot，没有先判断：

- 当前文档是否 dirty
- 当前尺寸是否变化
- 当前 preview 是否过期
- 当前目标文件是否需要写回

所以“零改动返回”并没有被短路。

一句话总结：

> 现在有缓存容器，但没有围绕“启动快显示、进入快切换、返回快落地”建立缓存优先的状态机和 fast-path。

---

## 3. 目标

## 3.1 体验目标

用户层面的目标是：

- 点击 artboard item 后，界面立刻切到 canvas 壳层
- 点击返回后，界面立刻回到 artboard 壳层
- 软件启动时，只要目标是 artboard，应优先尽快显示 board，而不是等待所有子 canvas 数据恢复

用户可接受：

- 某个 item 的 preview 晚一点清晰
- 切到 canvas 后前几十到几百毫秒内显示 loading shell / skeleton
- 返回 artboard 后目标 item 的 preview 稍后刷新

用户不可接受：

- 点击后 UI 完全不动，像没响应
- 因为后台保存没完成而被阻塞在原界面
- 零改动来回切换仍然稳定卡顿

---

## 3.2 技术目标

本轮优化后，链路要满足：

- `artboard` 成为真正的轻量视图层，首屏只依赖 board metadata 与 preview metadata
- `canvas` 加载拆成“文档壳初始化”和“图层像素 hydrate”两个阶段
- `returnToBoard()` 支持零改动 fast-path
- 后台保存、preview 重建、持久化写回与界面切换解耦
- 每个关键阶段都有 benchmark / tracing 指标，便于回归

---

## 4. 非目标

本方案本期不做：

- 重写文件格式本身
- 修改 `.ora/.psd` 读写协议
- 改造 brush / GPU 绘制主链路
- 引入复杂的跨进程共享内存缓存
- 做“实时外部文件变更监听”

重点只放在：

- 启动
- artboard 打开
- artboard 进入 canvas
- canvas 返回 artboard

---

## 5. 设计原则

## 5.1 先响应，再补数据

切换动作的第一原则是：

> 用户操作触发后，必须先让界面发生可见变化。

任何像素恢复、thumbnail 重建、磁盘写回，只要不是 correctness 必需的，都不能阻塞模式切换。

---

## 5.2 快路径必须显式建模，不能靠“碰巧缓存命中”

不能指望“内存里正好还有数据”来自然变快，而要在代码结构上明确区分：

- fast-path
- warm-path
- cold-path

每条路径要有清晰条件。

---

## 5.3 正确性优先于表面秒开

可以先切页后补数据，但不能因此引入：

- 返回 artboard 后丢失改动
- preview 与真实项目内容长期不一致
- 写回失败却没有状态暴露

因此需要把“后台任务状态”和“需要补偿的脏状态”显式记录下来。

---

## 6. 问题拆解

## 6.1 启动恢复慢

根因：

- `App.tsx` 在 `setIsReady(true)` 前先等待 `restoreArtboardOnStartup()` / `restoreOnStartup()`
- `restoreArtboardOnStartup()` 在桌面端会进一步走 `openBoardFromPath()`
- `openBoardFromPath()` 会调用 `loadDesktopBoardRuntime()`
- `loadDesktopBoardRuntime()` 又会为 board 内每个 managed item 同步加载完整项目 snapshot

结果：

- 首屏被所有 item 的项目读取阻塞

---

## 6.2 artboard 进入 canvas 慢

根因：

- 当前桌面端进入时优先从磁盘读取项目，而不是优先使用 `managedSnapshots`
- `loadProjectSnapshotIntoDocument()` 是同步完整恢复路径
- 图层像素 hydrate 被放在切换主流程内

结果：

- 点击到可用 canvas 之间的时间过长

---

## 6.3 canvas 返回 artboard 慢

根因：

- 当前返回动作里包含 snapshot 构建、thumbnail 生成、目标文件写回、preview 更新
- 没有零改动 short-circuit
- 没有后台 commit queue

结果：

- 即便没有改动，返回也可能走重路径

---

## 7. 总体方案

本方案采用“三层快化”策略：

1. `artboard` 轻量化：打开 board 时只加载 metadata 与 preview，不预读完整项目 snapshot
2. `canvas` 两阶段加载：先显示 canvas 壳层，再异步 hydrate 图层像素
3. `return` 异步提交化：先回到 artboard，再后台做 snapshot / preview / save

下面分别展开。

---

## 8. 方案 A：Artboard 轻量化加载

## 8.1 目标

把 `artboard` 从“预加载所有子文档”改成“只读 board + preview + 最小元数据”。

打开 artboard 时不应默认构造：

- 所有 item 的 `ProjectDataV2`
- 所有 layer bytes
- 所有 managed snapshot 的内存副本

---

## 8.2 新的加载模型

### 启动 / openBoard 只加载：

- `ArtboardDocumentV1` board JSON
- item transform / name / size / source path 等 metadata
- preview data URL

### 延后加载：

- `managedSnapshots[item.id]`
- 实际 `ProjectDataV2`

这些仅在下列时机加载：

- 用户进入某个 canvas
- 用户明确请求刷新 preview 且没有可用 cached preview
- 某个后台任务需要做 snapshot diff 或 metadata repair

---

## 8.3 推荐实现方式

为 artboard runtime 增加轻量模式，例如：

- `loadDesktopBoardRuntime(path, { hydrateManagedSnapshots: false })`

或拆成两个 API：

- `loadDesktopBoardShell()`
- `loadDesktopManagedSnapshot(item)`

推荐第二种，原因：

- API 语义更清晰
- 不会把一个函数继续堆成多职责
- 便于以后做按需预取与并发控制

---

## 8.4 preview 策略

当前桌面端已经有 `.artboard/previews/*.txt`，这很好，应继续利用。

推荐策略：

- 打开 board 时优先读 preview txt
- 缺 preview 时只显示占位卡片，不阻塞打开 board
- preview fallback 的真实重建放后台

这样可以保证：

- artboard 首屏一定快
- 缺 preview 时只是局部 item 模糊或占位，不影响整体进入

---

## 9. 方案 B：Canvas 两阶段进入

## 9.1 目标

把“进入 canvas”改成：

1. 立即切到 `canvas-edit`
2. 立刻显示 canvas shell
3. 背景恢复图层像素
4. hydrate 完成后进入 fully-ready

---

## 9.2 建议状态机

为 canvas 进入过程增加显式加载阶段：

- `idle`
- `shell-ready`
- `hydrating-layers`
- `ready`
- `failed`

切换时序：

1. 用户点击 item
2. `appMode` 立即切到 `canvas-edit`
3. 用文档元数据快速初始化 document shell
4. UI 立刻出现 canvas 容器和 loading overlay
5. 后台执行 layer image hydrate
6. 成功后切到 `ready`

---

## 9.3 数据优先级

进入时的数据优先级建议如下：

### 第一优先：内存中的 `managedSnapshots[item.id]`

如果当前 board 会话里已经有对应 snapshot，优先直接使用，避免重复磁盘读取。

### 第二优先：磁盘项目文件

若内存中没有，再从 `sourcePath` 加载。

### 第三优先：最小 metadata 壳

如果项目大、读取慢，允许先用 item 的：

- `documentSize.width`
- `documentSize.height`
- `dpi`

先创建空壳文档，再后台灌图层内容。

---

## 9.4 `loadProjectSnapshotIntoDocument()` 的职责拆分

当前这个函数把以下职责绑死在一起：

- 设置 document 基础状态
- 等待 layout / loader bridge 就绪
- 执行所有 layer image hydrate

应拆分为两层：

### `mountProjectShellIntoDocument()`

负责：

- width / height / dpi
- layer list metadata
- active layer selection
- filePath / fileFormat
- 触发 viewport center

该函数必须尽量同步、尽量轻。

### `hydrateProjectLayerImages()`

负责：

- 等待 loader bridge
- 逐层或批量加载 raster bytes
- 上报 hydrate metrics

这样 UI 就能先出来，像素后到。

---

## 10. 方案 C：Return to Artboard 异步提交化

## 10.1 目标

返回 artboard 的核心目标是：

> 先回去，再提交。

用户点击返回后，界面应先回 artboard，后台再完成：

- snapshot rebuild
- preview regenerate
- target save
- board autosave

---

## 10.2 必须先加零改动 fast-path

返回路径第一步必须先判断：

- `useDocumentStore.getState().isDirty`
- `pendingResizeSync`
- 文档尺寸是否变化
- preview 是否明确需要刷新

如果以上都没有变化，直接：

1. 切回 `artboard-browse`
2. 恢复 viewport / selected item
3. 跳过 snapshot build
4. 跳过 target write
5. 跳过 preview regenerate

这是本轮 ROI 最高的一条快路径。

---

## 10.3 对有改动的返回路径改成后台任务

若有改动，则切回 artboard 后再开启后台提交任务。

建议增加 `return commit job` 概念，状态包括：

- `queued`
- `building-snapshot`
- `writing-project`
- `refreshing-preview`
- `saving-board`
- `done`
- `failed`

UI 上可以先不做复杂提示，但 store 里必须有状态，以便：

- 防止重复触发
- 保存失败后可重试
- 后续做 toast / badge / debug metrics

---

## 10.4 preview 更新策略

返回后，当前 item 可以先使用旧 preview 占位，随后异步替换成新 preview。

若希望避免用户看到旧图太久，可增加：

- item 上的 `previewUpdating` 标记
- 或半透明 shimmer / spinner

但这属于次级体验，不是本轮必须项。

---

## 11. 推荐实施顺序

必须按 ROI 和风险排序，不建议一口气重写全部。

## Phase 0：打点与基线

先为以下阶段加 timing：

- startup restore total
- open board shell
- open board previews
- enter canvas cold / warm
- canvas shell mount
- canvas layer hydrate
- return fast-path
- return snapshot build
- return write project
- return refresh preview

输出方式：

- 开发环境 console timing
- 可选接入现有 benchmark session

目标：先量化，避免后面“感觉变快了”但没有证据。

---

## Phase 1：返回路径零改动 fast-path

这是最应该先做的。

原因：

- 代码改动面相对小
- 用户主观收益非常直接
- 可以立刻解决“什么都没改返回还是慢”的抱怨

完成标准：

- 零改动返回不再构建 snapshot
- 零改动返回不再写目标文件
- 零改动返回不再重建 preview

---

## Phase 2：进入 canvas 两阶段加载

完成标准：

- 点击 item 后立刻进入 canvas shell
- layer hydrate 与模式切换解耦
- 内存 snapshot 优先于磁盘读取

---

## Phase 3：artboard 启动 / 打开轻量化

完成标准：

- 打开 board 时不再全量加载 managed snapshots
- preview 缺失不会阻塞 board 打开
- 启动恢复 artboard 时明显更快看到界面

---

## Phase 4：后台提交队列与失败补偿

完成标准：

- 有改动返回 artboard 不阻塞切换
- 后台写回可观测、可重试
- 失败时不会悄悄吞掉脏状态

---

## 12. 需要新增或调整的状态

建议新增以下前端状态：

### artboard 侧

- `boardShellReady`
- `previewLoadStateByItemId`
- `snapshotAvailabilityByItemId`

### canvas 进入侧

- `canvasEntryState`
- `canvasHydrationSessionId`
- `canvasHydrationError`

### return 侧

- `returnCommitStateByItemId`
- `lastCommittedSnapshotAt`
- `previewRefreshPendingByItemId`

这些状态是否全部都要持久化？

- 大部分不需要持久化
- 只有真正影响恢复和一致性的脏状态需要落盘

---

## 13. 风险与应对

## 13.1 风险：先切页后 hydrate 可能暴露短暂空白状态

应对：

- 明确设计 loading shell
- `shell-ready` 必须有可见反馈，而不是白屏

---

## 13.2 风险：后台提交失败导致 artboard preview 与真实文件不一致

应对：

- 保留 dirty / pending commit 状态
- 提供 retry 入口
- 失败时不要把文档误标为 clean

---

## 13.3 风险：内存 snapshot 与磁盘状态不一致

应对：

- 内存 snapshot 只作为当前会话优化源，不作为跨会话真相来源
- 新会话恢复仍以磁盘为准
- 明确 warm-path 与 cold-path 的数据优先级

---

## 14. 验收标准

本方案落地后的验收不看“代码改了多少”，只看这几条是否成立：

### 启动到 artboard

- 首屏优先出现 artboard 壳层
- board 中单个 preview 缺失不会阻塞整体打开

### artboard 进入 canvas

- 点击后立即发生界面切换
- canvas shell 与 layer hydrate 分离

### canvas 返回 artboard

- 零改动返回走 fast-path
- 有改动返回不阻塞界面切换

### 一致性

- 返回后的 item preview 最终能与真实项目一致
- 后台保存失败时状态可见、可重试

---

## 15. 本轮建议的最小实现集

如果要控制风险并尽快见效，建议本轮只做以下最小集合：

1. 为 enter / return / startup 加 benchmark 打点
2. 给 `returnToBoard()` 加零改动 fast-path
3. 拆分 `loadProjectSnapshotIntoDocument()` 为 shell mount 与 layer hydrate 两段
4. `enterSelectedCanvas()` 优先使用 `managedSnapshots[item.id]`
5. `loadDesktopBoardRuntime()` 改成默认只加载 board + preview，不全量 hydrate managed snapshot

这 5 项已经足以显著改变体感。

后台提交队列、失败补偿 UI、preview shimmer 等可以放在第二轮。

---

## 16. 结论

当前 artboard / canvas 的慢，不是单点文件 IO 慢，而是整个模式切换链路仍然采用“同步恢复完整内容”的架构。

真正要改的是切换模型本身：

- artboard 打开只加载壳
- canvas 进入先显示壳、再 hydrate 内容
- canvas 返回先切回 artboard、再后台提交

对你提的那个关键判断，结论可以明确写成一句话：

> 现在不是完全没有缓存，而是缓存没有被设计成真正的快路径，导致零改动返回、启动恢复、进入 canvas 这些高频动作仍然被同步重活阻塞。

这也是本方案的改造方向。

