# 2026-04-15 Sutu P2.5 Workspace Benchmark

## Summary

当前 benchmark 已更新为更贴近 2026-04-15 性能重构计划的热路径覆盖：

1. `metadata-only` 保存请求在 Rust 边界上完全省略 `managed_snapshots / previews`
2. dirty save 改为测 `dirty_tile_payloads_by_item` 的 tile-native transport 路径
3. canvas load 同时保留旧 `load_sutu_canvas_snapshot` 与新 `load_sutu_canvas_snapshot_transport` 对照

本轮结果说明两件事：

1. **save 热路径确实比旧的 PNG decode + retile 路径更快了**
2. **当前 benchmark 仍不能单独证明真实交互体感，因为它还没覆盖前端 request build、IPC、snapshot export、transport decode、canvas hydrate**

## How To Run

```bash
pnpm benchmark:workspace
pnpm test -- src/artboard/__tests__/persistQueue.test.ts src/artboard/__tests__/sutuSavePayload.test.ts
```

后端 benchmark 入口：

- `src-tauri/src/bin/sutu_workspace_benchmark.rs`

前端相关实现与现有探针：

- `src/artboard/sutuSavePayload.ts`
- `src/artboard/returnCommit.ts`
- `src/artboard/projectBridge.ts`
- `src/components/Canvas/useGlobalExportsLayerLoader.ts`

## Result Snapshot

### 1. metadata-only layout save

场景：6 个 1024 canvas，artboard 只改 item transform；循环保存时在 Rust 请求边界上不再传 `managedSnapshots / previews`。

结果：

- backend `metadata_only_save` p50: `5.54ms`
- backend `tx_commit_ms` 平均: `3.66ms`
- `snapshot_write_ms`: `~0ms`
- `preview_write_ms`: `~0ms`
- `load_board_shell`: `2.64ms`
- legacy `load_canvas_snapshot`: `5.17ms`
- transport `load_canvas_snapshot_transport`: `41.50ms`

结论：

- **metadata-only backend 提交本身仍然很轻。**
- 但这个 benchmark 只测 Rust 侧，不包含前端 request build / IPC，所以它不能单独回答“拖动画板为什么还卡”。
- 对没有 tile-head 重建负担的小场景，transport load 反而可能更重，因为它会直接返回可 hydrate 的 RGBA transport payload。

### 2. dirty tile transport save (4K / 1024 tiles)

场景：4096 画布、4 层、每次 commit 1024 dirty tiles，走 `dirty_tile_payloads_by_item`。

结果：

- `dirty_tile_transport_save` p50: `846.43ms`
- `dirty_tile_collect_ms` 平均: `812.64ms`
- `dirty_tile_write_ms` 平均: `13.21ms`
- `tx_commit_ms` 平均: `12.43ms`
- legacy `load_canvas_snapshot`: `3177.55ms`
- transport `load_canvas_snapshot_transport`: `1123.92ms`

对照同一仓库本次旧路径控制组（整层 PNG decode + retile）：

- legacy `dirty_tile_save` p50: `1823.48ms`
- legacy `load_canvas_snapshot`: `3633.32ms`

结论：

- **tile-native dirty save 明显优于旧路径。**
- 4K 全量 dirty 场景下，save p50 大约从 `1823ms` 降到 `846ms`。
- load transport 也优于 legacy load，但仍然在秒级，说明 `enter canvas` 的慢点还没有完全解决。

### 3. 8K interleaved transport save

场景：8K 画布、3 层、metadata-only 与 dirty-tile payload commit 交错提交。

结果：

- `interleaved_metadata_only_save` p50: `6.26ms`
- `interleaved_dirty_tile_transport_save` p50: `159.23ms`
- `dirty_tile_collect_ms` 平均: `147.61ms`
- `dirty_tile_write_ms` 平均: `2.27ms`
- `tx_commit_ms` 平均: `4.64ms`
- legacy `load_canvas_snapshot`: `1826.34ms`
- transport `load_canvas_snapshot_transport`: `1483.01ms`

对照同一仓库本次旧路径控制组：

- legacy `interleaved_dirty_tile_save` p50: `1303.18ms`

结论：

- **8K sparse dirty return commit 的 save 热路径已经有数量级改善。**
- 但 `load_canvas_snapshot_transport` 仍然高，说明用户在 `artboard -> canvas` 进入时，未必能直接感受到同比例的提升。

## What The Benchmark Can Prove

当前 benchmark 可以证明：

1. Rust 侧 metadata-only save 不是主要瓶颈。
2. `dirty_tile_payloads_by_item` 确实把 dirty save 从旧 PNG 回切路径上拉下来了。
3. 对 tile-backed board，`load_sutu_canvas_snapshot_transport` 比 legacy load 更接近目标方向。

## What The Benchmark Still Cannot Prove

当前 benchmark 还不能证明真实 UI 体感，因为缺少以下维度：

1. front-end request build bytes / ms
2. IPC serialize / deserialize ms
3. front-end snapshot export ms（`return snapshot build`）
4. transport decode ms
5. canvas hydrate ms
6. drag / pan / enter / return 期间的 frame-time / jank 统计

也就是说，**当前 benchmark 已能反映“后端热路径是否更合理”，但还不能完整反映“用户手感是否明显变快”。**

## Root-Cause Assessment

结合本轮 benchmark 与现有代码路径，当前结论应更新为：

1. `metadata-only` 卡顿如果仍存在，更可能在前端 request build、IPC 或交互期保存触发频率，而不是 SQLite 事务本身。
2. `canvas -> artboard` return save 已明显受益于 dirty tile payload transport，但并未完全消灭 `dirty_tile_collect_ms`，因为当前实现仍需在 Rust 侧做 payload 整理与压缩。
3. `artboard -> canvas` enter load 仍然偏慢，transport load 只解决了“不要回生成整层 PNG 再传”的方向问题，但没有覆盖前端 decode / hydrate 成本，也没有把 Rust load 压到足够低。

## Next Action

要让 benchmark 真正回答用户体感，下一步至少还要补：

1. `buildSutuBoardSaveRequest()` 的独立 benchmark 输出：request bytes、preview decode ms、managed snapshot bytes
2. `invoke('save_sutu_board') / invoke('load_sutu_canvas_snapshot_transport')` 前后埋点：IPC serialize + deserialize
3. `returnCommit.ts` 的 `return snapshot build` 统计落盘化
4. `useGlobalExportsLayerLoader.ts` 的 transport decode / canvas hydrate 统计汇总
5. Artboard 真实交互 trace：拖动期间 save 次数、每帧时长、commit 触发点