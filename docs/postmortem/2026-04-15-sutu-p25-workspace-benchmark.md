# 2026-04-15 Sutu P2.5 Workspace Benchmark

## Summary

本轮补齐了 `.sutu` Phase 2.5 所需的 benchmark 入口，并对当前实现跑了三类核心场景：

1. artboard 仅移动 canvas 排布位置的 `metadata_only` 保存
2. `1000+ dirty tile` 反复 commit
3. `8K + 多图层 + metadata-only / dirty-tile` 交错提交

同时补了 frontend payload benchmark 与 persist queue 边界测试，目的是把“文件格式慢”与“链路实现慢”拆开看。

## How To Run

```bash
pnpm benchmark:workspace
pnpm test -- src/artboard/__tests__/persistQueue.test.ts src/artboard/__tests__/sutuSavePayload.test.ts
```

后端 benchmark 可执行入口：

- `src-tauri/src/bin/sutu_workspace_benchmark.rs`

前端 benchmark / safety probes：

- `src/artboard/sutuSavePayload.ts`
- `src/artboard/persistQueue.ts`

## Result Snapshot

### 1. metadata-only layout save

场景：6 个 1024 canvas，artboard 只改 item transform，不写 snapshot / preview。

结果：

- backend `metadata_only_save` p50: `5.24ms`
- backend `metadata_only_save` p95: `6.44ms`
- backend `tx_commit_ms` 平均: `4.36ms`
- backend `snapshot_write_ms`: `~0ms`
- backend `preview_write_ms`: `~0ms`
- board shell load: `2.79ms`
- single canvas snapshot load: `5.11ms`

结论：

- **后端 SQLite metadata-only 提交本身不慢**。
- 当前 metadata-only 场景没有表现出“格式层面天然很重”的证据。

### 2. frontend metadata-only payload benchmark

场景：6 个 item，`managedSnapshotWriteMode: 'none'`，`previewWriteMode: 'none'`。

结果：

- request build total: `5.32ms`
- preview decode: `2.58ms`
- decoded preview bytes: `147,456`
- managed layer bytes: `393,216`
- thumbnail bytes: `73,728`
- flattened bytes: `196,608`
- final request JSON bytes: `6,495,070`

结论：

- **即使最终 write mode 是 `none`，前端仍然会先把全部 preview 解码，并把全部 managedSnapshots 一起放进 save request。**
- 这说明 artboard 里“只是移动 layout 也有卡顿”的一部分，很可能不是 SQLite 写入，而是 **payload 准备 + IPC 序列化**。

### 3. 1000+ dirty tile repeated commit

场景：4096 画布、4 层、每次 commit 1024 dirty tiles，重复 4 次。

结果：

- `dirty_tile_save` p50: `1397.83ms`
- `dirty_tile_collect_ms` 平均: `1357.74ms`
- `dirty_tile_write_ms` 平均: `10.69ms`
- `tx_commit_ms` 平均: `11.48ms`
- `orphan_cleanup_ms` 平均: `0.08ms`
- load current canvas snapshot: `2987.14ms`

结论：

- **主瓶颈不是 SQLite commit，也不是 tile blob 写入。**
- 绝大部分时间都花在 `dirty_tile_collect_ms`，也就是当前实现里从整层 PNG 解码并重新切 tile 的过程。

### 4. 8K multilayer interleaved save

场景：8K 画布、3 层、metadata-only 与 dirty-tile 交错提交。

结果：

- `interleaved_metadata_only_save` p50: `16.23ms`
- `interleaved_dirty_tile_save` p50: `1100.54ms`
- `dirty_tile_collect_ms` 平均: `1074.44ms`
- `dirty_tile_write_ms` 平均: `2.10ms`
- `tx_commit_ms` 平均: `10.62ms`
- 8K current canvas snapshot load: `1473.30ms`

结论：

- 8K sparse dirty save 依然不是事务提交慢，而是 **tile collect / layer decode 路径慢**。
- metadata-only 在 backend 仍然是低毫秒级。

## Persist Queue Boundary

`persistQueue` 新增了统计接口与 burst 测试。当前边界已明确：

- 运行中 job: 最多 1 个
- 待执行 pending job: 最多 1 个
- pending job 内部可合并多个 resolver / 请求意图
- burst 8 次 enqueue 的测试结果：`executedCount = 2`，`maxPendingResolverCount = 7`

结论：

- 当前写队列不会无限拉长成真正的多节点 backlog。
- 风险不在“队列长度失控”，而在 **单个 save job 本身过重**。

## Root-Cause Assessment

当前体感不达标，主要不是 `.sutu` 单文件格式方向错误，而是两条实现路径仍然过重：

1. **frontend metadata-only save 仍然准备大 payload**
   - write mode 已经是 `none`
   - 但 preview decode 与 managed snapshot 仍然会进入 request build
2. **backend dirty tile commit 仍然依赖整层 PNG decode + tile 提取**
   - `dirty_tile_collect_ms` 远大于 `dirty_tile_write_ms`
   - SQLite 事务层只占很小一部分

因此，当前问题更准确地说是：

- `metadata-only` 卡顿偏向 **前端 payload / IPC**
- `dirty-tile return commit` 卡顿偏向 **后端 tile collect 实现**

而不是 `.sutu` / SQLite 设计本身天然比旧 JSON 慢。

## Safety Boundary

当前 P2.5 可确认的边界：

1. `metadata_only` backend save 在小中型 board 下维持低毫秒级。
2. 写队列结构边界稳定，为 `1 running + 1 pending merged job`。
3. 当前 `orphan_cleanup_ms` 对热路径影响极小，暂时不是主瓶颈。
4. 当前真正不可接受的热路径在 `dirty_tile_collect_ms`，不是 commit 写库。

## Next Action

下一轮如果继续优化，优先级应该是：

1. metadata-only save request 不再携带全量 preview / managedSnapshots。
2. dirty tile commit 直接基于 tile head / dirty tile source，而不是每次从整层 PNG 全量解码回切。
3. load current canvas snapshot 继续拆解，确认 8K load 的 decode / compose 开销。
