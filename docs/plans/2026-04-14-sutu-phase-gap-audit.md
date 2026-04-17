> 日期：2026-04-14  
> 状态：Working Draft  
> 关联文档：[2026-04-13-unified-sutu-workspace-format-plan.md](./2026-04-13-unified-sutu-workspace-format-plan.md) / [2026-04-14-sutu-sqlite-schema-design.md](./2026-04-14-sutu-sqlite-schema-design.md)  
> 一句话结论：当前分支已经具备 `.sutu` 最小容器、artboard/canvas 基础读写和会话心跳雏形，但整体仍明显停留在 Phase 1~1.5 过渡态，离 schema 设计稿的 head/commit/tile 持久化模型还有结构性缺口。

---

## 1. 审计范围

本审计基于当前分支实现，目标是回答两件事：

1. 原计划里哪些项已经真实落地。
2. 当前实现里哪些部分属于可接受的最小前进，哪些属于必须回收的过渡态偏航。

不在本审计中讨论新的方案替代，也不把局部体验优化视为计划完成。

---

## 2. 当前已完成的基础能力

- [x] 已引入 `.sutu` 单文件 SQLite 容器，并在桌面 artboard 路径上完成基础保存/加载。
- [x] 已把 managed canvas 基础快照写入 `.sutu`，不再强依赖 `.sutuboard + sidecar` 才能运行。
- [x] 已把 preview 二进制写入 `.sutu`，不再依赖 preview txt 才能读取 `.sutu`。
- [x] 已补齐最小 roundtrip 测试，覆盖单 artboard + 单 canvas 基础保存/读取。
- [x] 已建立 `app_sessions` 最小会话表、heartbeat、正常关闭清理和 stale session 标记。
- [x] 已支持只读打开判定与崩溃恢复候选探测的基础测试。

---

## 3. 主要偏航点

### 3.1 容器存在，但语义仍是过渡态

- [ ] 当前核心表仍是 `sutu_meta`、`artboard_document`、`canvas_snapshots`、`canvas_layers`、`previews`、`binary_blobs`。
- [ ] 设计稿要求的 `project_meta / artboards / artboard_items / canvases / layers / raster_layers / tile_blobs / layer_tile_heads / commits / project_heads` 尚未真正落地。
- [ ] 这意味着当前 `.sutu` 更像“把 board JSON + 完整 canvas snapshot 塞进 SQLite”，还不是最终的统一工作格式语义。

### 3.2 保存粒度仍是 snapshot，不是 tile

- [ ] 当前 managed canvas 持久化主语义仍是完整项目快照写入 `canvas_snapshots + canvas_layers`。
- [ ] 设计稿要求的 dirty tile 采集、tile blob 事务写入、head 推进目前未实现。
- [ ] 这部分是 Phase 2 的主缺口，也是后续性能与体积控制的关键阻塞点。

### 3.3 session 能探测冲突，但 recovery 还没有 commit/head 恢复能力

- [x] 当前已能记录 open/closed/crashed 状态。
- [x] 当前已能把 stale writer 识别为 recovery candidate。
- [ ] 当前没有把恢复动作绑定到 `project_heads.last_good / autosave / active`。
- [ ] 现在的 recovery 还只是“检测到疑似异常退出”，不是“可回滚到最近成功 commit”的完整恢复链路。

### 3.4 preview 已入库，但仍属于过渡模型

- [x] `.sutu` 已能保存 preview 二进制并在 artboard 读取。
- [ ] preview 仍是一 item 一 preview 的简单表结构，还没有和最终 `commit/head/render cache` 语义统一。
- [ ] 当前实现能支撑最小浏览体验，但还不足以作为最终 preview 存储方案冻结。

### 3.5 artboard/canvas 切换仍是补丁式收口

- [x] 返回 artboard 的数据丢失问题已修复。
- [x] 当前已支持 `.sutu` 返回时基础 session 续租。
- [ ] `returnCommit` 状态机仍未完全重构到计划要求的“两阶段提交 + head 推进 + 补偿/重试”语义。
- [ ] `unsynced`、失败补偿、zero-change fast path 的最终语义尚未完全对齐计划稿。

### 3.6 ORA / PSD 仍未降级到纯导入导出角色

- [ ] 当前桌面整体工程里 ORA 仍然承担部分工作态心智。
- [ ] 计划稿要求 `.sutu` 成为主工作格式，ORA/PSD 仅作为导入导出兼容格式，这一点还没有完全收口。

### 3.7 checkpoint / compact / GC 尚未进入 `.sutu` 主线

- [ ] 设计稿中的 `commits / project_heads / commit_changed_tiles / GC / compact` 仍未进入当前主实现。
- [ ] 这意味着大文件长期写入、膨胀控制、无引用 tile 回收仍没有正式方案落地。

---

## 4. 分 Phase 对齐结果

### Phase 0

- [x] `.sutu` 扩展名与主工作格式语义已冻结。
- [x] SQLite schema v1 设计文档已写完。
- [x] 当前实现与设计稿 gap 清单已形成本文档。

### Phase 1

- [x] 支持创建与保存 `.sutu` 文件。
- [x] 支持 artboard 基础读写。
- [x] 支持 managed canvas 基础读写。
- [ ] 实现表语义仍未对齐最终 schema 设计稿。
- [x] 最小 roundtrip 用例已补齐。

### Phase 1.5

- [x] 已明确 v1 基础打开语义：单 writer，冲突时只读打开。
- [x] 已建立 open session 标记、heartbeat、正常关闭清理。
- [ ] crash recovery 只有候选探测，没有完整恢复动作。
- [x] 只读打开 / 冲突提示 / 异常退出恢复基础测试已存在。

### Phase 2

- [ ] tile 持久化主链路未开始。
- [ ] dirty tile 采集接口未建立。
- [ ] tile blob + head 更新事务未建立。
- [ ] preview 仍未统一到最终方案。

### Phase 2.5

- [ ] 性能压测与大文件验证未开始。

### Phase 3

- [ ] artboard 仍未完全以 `.sutu` head / preview / metadata 作为唯一恢复源。
- [ ] canvas 进入流程尚未完全 head-first。
- [ ] `returnCommit` 最终状态机未完成。
- [ ] `unsynced` / 重试 / 补偿语义未完成。

### Phase 4

- [ ] ORA/PSD 导入导出桥接未开始。

### Phase 5

- [ ] checkpoint / compact / GC 未开始。

---

## 5. 当前可接受的过渡态

以下过渡态可以暂时保留，但必须明确不是终态：

- [x] 用 `artboard_document.board_json` 承载 artboard 基础 shell。
- [x] 用 `canvas_snapshots + canvas_layers` 承载最小 managed canvas roundtrip。
- [x] 用 `previews + binary_blobs` 承载最小浏览预览。
- [x] 用 `app_sessions` 先完成 writer 会话与 crash candidate 基础设施。

这些实现的价值是打通 `.sutu` 最小可用路径，而不是替代后续 Phase 2~5。

---

## 6. 必须回收的偏航项

- [ ] 不能把“snapshot 已经能存进 SQLite”误判为“schema v1 已完成”。
- [ ] 不能继续把 preview 当前表结构当作最终方案默认冻结。
- [ ] 不能让 `returnCommit` 长期停留在补丁式状态机上。
- [ ] 不能把 crash candidate 探测误判为完整 recovery 已完成。
- [ ] 不能再把额外性能优化当作主线完成标准。

---

## 7. 后续顺序建议

严格按 `task_plan.md` 继续：

1. 先收 Phase 1.5 缺口：把 recovery 从“可探测”补到“可恢复到最近成功 commit/head”。
2. 然后进入 Phase 2：建立 tile 持久化和 head/commit 事务主链路。
3. 在 Phase 2 完成前，不再把 `.sutu` 当前 snapshot 实现包装成最终架构。
4. 等 head/tile 模型成立后，再收 Phase 3 的 artboard/canvas 切换语义。