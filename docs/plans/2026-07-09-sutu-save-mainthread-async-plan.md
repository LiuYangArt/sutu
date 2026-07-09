# .sutu 保存主线程卡顿优化计划（异步化 + 提速）

- 日期：2026-07-09
- 状态：已实施（见下方「实施结果」；A4/A5 因桌面恢复路径依赖整层快照，暂缓并入后续 .sutu 传输层改造）
- 实施结果（2026-07-09，实机验证通过）：
  - Phase A（.sutu 路径止血）：A1/A2/A3(改为 IndexedDB 按 dirty 子集写入)/A6 已完成。
  - Phase P（PSD 路径，计划外新增）：manual save 的 workspace checkpoint 合并进 `save_project_v2` 单次 IPC；桌面 autosave 增加输入空闲门控（绘画中不触发）。
  - Phase B（改为优先覆盖 PSD 手动保存）：新增 `save_project_v2_raw` 二进制帧命令（SUTB 帧：header JSON + raw RGBA/LZ4 blobs），前端跳过 PNG 编码与 JSON 内联像素，Rust 直接消费 raw 数据写 PSD，失败自动回退 JSON 路径；raw-vs-JSON 像素一致性 Rust 测试通过。
  - Phase C：帧组装 + LZ4 压缩移入 Web Worker（零拷贝 transfer）；GPU 回读行拷贝按 4ms 预算分帧。
  - 另修复 dev 模式性能失真：`src-tauri/Cargo.toml` dev profile 依赖包 `opt-level = 2`。
  - codex 实施计划存档于 `.codex-plans/2026-07-09-save-*.md`。
- 关联文档：
  - `docs/plans/2026-04-15-sutu-workspace-performance-refactor-plan.md`（codec 三层切分，本计划是其执行子集）
  - `docs/postmortem/2026-04-15-sutu-p25-workspace-benchmark.md`
- 目标：保存（autosave / 显式保存 / 退出保存）期间，绘画与 UI 不出现可感知卡顿（主线程单次长任务 < 16ms）；同时缩短端到端保存耗时。

## 1. 现状诊断（已核实，附代码位置）

Rust 端 `save_sutu_board` 已用 `tauri::async_runtime::spawn_blocking`（`src-tauri/src/commands/commands_workspace.rs:87`），SQLite 事务提交本身很快（benchmark：metadata-only p50 ≈ 5.5ms）。**卡顿全部来自前端主线程的保存前数据准备**，按执行顺序：

| # | 步骤 | 位置 | 阻塞性质 |
|---|------|------|---------|
| 1 | 桌面端保存仍先写 IndexedDB 并深拷贝全部 managedSnapshots | `src/stores/artboard.ts:350`（`persistCurrentBoardStateNow`） | 大对象克隆 |
| 2 | GPU→CPU 脏 tile 同步 | `useCanvasGpuSyncRuntime.ts:229` | 部分异步，但后续消费在主线程 |
| 3 | 逐 tile 同步 `getImageData` | `src/components/Canvas/useGlobalExports.ts:172` | 同步像素拷贝，tile 越多越久 |
| 4 | 逐 tile 纯 JS LZ4 压缩 | `useGlobalExports.ts:188`、`projectBridge.ts:236` | CPU 密集 |
| 5 | 逐 tile / preview Base64 编码 | `useGlobalExports.ts:195`、`sutuSavePayload.ts:199,241` | CPU 密集 + 内存膨胀 33% |
| 6 | 整层 PNG 编码 + `Array.from(bytes)` 转 number[] | `projectBridge.ts:385-396` | 显式保存 `writeMode:'all'` 时逐层执行，最重 |
| 7 | 全量 `JSON.stringify(request)` 仅为统计字节数 | `sutuSavePayload.ts:301` | 巨型序列化，纯浪费 |
| 8 | `invoke('save_sutu_board', { request })` 单次携带含 Base64 的巨型 JSON | `src/artboard/persistence.ts:231` | Tauri IPC JSON 序列化在主线程 |
| 9 | Rust 侧 `dirty_tile_collect_ms` p50 ≈ 812ms | benchmark 报告 | Base64 解码 + JSON 解析代价 |

另有偏航点：显式保存硬编码 `managedSnapshotWriteMode: 'all', previewWriteMode: 'all'`（`artboard.ts:408-409`），绕过了已有的 dirty 机制。

## 2. 设计原则

1. **保存 = 快照阶段（同步、极短）+ 后台阶段（编码/传输/落盘，不碰主线程）**。快照阶段只做：冻结当前 dirty tile 集合、递增保存代际号（generation）；绘画产生的新 dirty 写入新集合，与保存中的快照互不干扰（双缓冲 dirty set）。
2. **热路径彻底去 PNG、去 Base64、去 JSON 内联像素**。像素数据以二进制（ArrayBuffer）传输；PNG 仅保留给导出/缩略图等冷路径，且缩略图编码也不在保存热路径同步做。
3. **压缩下沉到 Rust**。前端只负责把 raw RGBA tile 二进制送过 IPC；zstd/lz4 压缩在 Rust `spawn_blocking` 线程做（Rust 压缩比 JS 快一个量级，且天然不占 UI 线程）。
4. 不改 `.sutu` SQLite schema 与落盘格式（`raw_rgba_lz4`/`raw_rgba_zstd` codec 已支持），只改前端准备与 IPC 传输层，控制风险。

## 3. 实施阶段

### Phase A：止血（低风险，先做）

A1. 删除 `sutuSavePayload.ts:301` 的全量 `JSON.stringify` 字节统计；`requestJsonBytes` 改为估算（各 payload 长度累加）或直接置 0 并在字段注释说明。

A2. 显式保存去掉硬编码 `'all'`（`artboard.ts:408-409`）：默认走 `dirty`；仅在「另存为 / 首次保存 / 用户显式要求完整重写」时用 `'all'`。首次保存判定：该 board 尚无成功保存记录。

A3. 桌面端（`runtime === 'tauri'`）跳过 `saveWebBoardRuntime` 的像素部分：IndexedDB 只写轻量元数据（布局/设置），不再克隆 `managedSnapshots`。需确认 Web 端行为不变（用 runtime 分支，不动 web 路径）。

A4. 整层 PNG（`layerPngBytes/flattenedPngBytes`）移出保存热路径：`buildCurrentProjectSnapshot` 在保存触发时以 `includeLayerPngBytes:false, includeFlattenedImage:false` 调用；缩略图（`thumbnailPngBytes`）保留但降频（见 A5）。若 Rust 端 load 路径依赖整层 PNG，改为依赖 tile 数据重建（load 路径已支持 tile transport，见 benchmark 报告）。

A5. 缩略图节流：thumbnail 编码改为独立的低频任务（如保存成功后 `requestIdleCallback` 内生成，或每 N 次保存/每 30s 一次），编码用 `OffscreenCanvas.convertToBlob`。

A6. `getImageData` 分帧：`readLayerTileRgbaPayload` 的逐 tile 循环插入时间预算（每帧最多 ~6ms，超出则 `await new Promise(r => requestAnimationFrame(r))` 让出）。这是 Phase B 完成前的过渡措施。

**Phase A 验收**：4096 画布 / 4 层 / ~1000 脏 tile 场景下，保存期间主线程最长任务（Performance longtask）从秒级降到 < 50ms；显式保存不再逐层 PNG 编码（trace 中无 `toBlob`）。

### Phase B：二进制 IPC + 压缩下沉（核心收益）

B1. 新增 Tauri 命令 `save_sutu_board_binary`（或对现有命令加二进制通道）：
   - 前端用 Tauri 2 的 raw payload 能力：`invoke(cmd, payload: ArrayBuffer)` / `tauri::ipc::Request` + `InvokeBody::Raw`，metadata 走 header 或前置 JSON 段。
   - 自定义帧格式：`[header JSON length u32][header JSON][tile0 bytes][tile1 bytes]...`，header 内含每个 tile 的 `layerId/tileX/tileY/w/h/offset/len/codec`。
   - tile 像素以 **raw RGBA 未压缩** 二进制发送（无 Base64、无 LZ4、无 JSON 内联）。
   - 若单次 payload 过大（阈值建议 64MB），按 layer 或 tile 批次分多次 invoke，最后一次 `commit` 调用带 generation 号在 Rust 端聚合成单 SQLite 事务（Rust 侧用 `HashMap<generation, PendingSave>` 暂存，超时 60s 清理）。

B2. Rust 端在 `spawn_blocking` 内做 zstd（level 1~3）压缩后写 `tile_blobs`（codec 记 `raw_rgba_zstd`）。删除现有 Base64 解码 + JSON tile 解析路径的热路径使用（保留兼容旧调用直到前端切换完成，然后移除）。预期消灭 benchmark 中 812ms 的 `dirty_tile_collect_ms`。

B3. 前端删除保存热路径中的 `compressLz4PrependSize` 与 `bytesToBase64`（`useGlobalExports.ts`、`sutuSavePayload.ts` 相应分支）。preview 若仍需传输，同样走二进制帧。

**Phase B 验收**：
- 同场景端到端保存耗时（前端触发→Rust 事务提交回执）相比现状下降 ≥ 60%；
- IPC payload 体积下降 ≥ 25%（去 Base64）；
- Rust `dirty_tile_collect_ms` < 50ms。

### Phase C：像素读取与调度彻底异步化

C1. GPU 直读路径：脏 tile 像素改由 WebGPU `copyTextureToBuffer` + `mapAsync` 直接从 GPU 层纹理异步读回（绕过 2D canvas + `getImageData`）。`mapAsync` 完成后立刻 `transfer` ArrayBuffer 给保存流水线，不做主线程拷贝。注意：readback 仅发生在保存时刻，不违反「绘画阶段不 readback」的 GPU-first 约束——但必须限速（每帧最多 M 个 tile 的 copy 提交，M 由预算测定，初始 16），避免与绘画提交抢 GPU 队列。

C2. 双缓冲 dirty set + generation：
   - `beginSave()`：`savingTiles = currentDirtyTiles; currentDirtyTiles = new Set(); generation++`。
   - 保存期间新笔触写 `currentDirtyTiles`；若某 tile 在保存中又被画脏，该 tile 本次保存仍用快照时读到的像素？——**不需要像素级快照**：tile 读取发生在 beginSave 之后异步进行，若读取时 tile 已被新笔触改写，读到新内容也是一致的（更新的数据），只需保证该 tile 同时保留在 `currentDirtyTiles` 中以便下次保存再写一次。实现上：tile 被再次画脏时若 `savingTiles` 尚未读取它，无需处理；若已读取，加回 `currentDirtyTiles`。为简化，规则定为「保存期间任何新 dab 命中的 tile 一律加入 `currentDirtyTiles`」，天然满足。
   - 保存失败：`currentDirtyTiles = currentDirtyTiles ∪ savingTiles`，回滚代际。
3. 保存并发控制：同一时刻最多一个保存 flight；保存中再次触发 autosave 只置 pending 标记，完成后若 pending 且 dirty 非空则续跑。

C3. checkpoint（`saveSutuCheckpoint`）改为保存成功后的低优先级后台任务（复用 Rust 侧已落盘数据做 SQLite 内部复制，不再从前端重传数据；若当前实现需要前端数据，改为 Rust 端 `INSERT ... SELECT`）。

**Phase C 验收**：
- 保存期间持续绘画：输入延迟无可测退化（用现有输入链路回归 + 手测）；
- 主线程 longtask（保存窗口内）全部 < 16ms；
- `pnpm check:all` 全绿；`pnpm benchmark:workspace` 不回退。

### 可选 Phase D（视 B/C 收益决定是否做）

- tile 内容 hash（xxhash，Rust 端压缩前算）去重：内容未变的"假脏" tile 跳写。
- Worker 池并行做 C1 中 mapAsync 之后的任何残余 CPU 处理（预期 B/C 后基本无残余，故 Worker 方案降级为备选而非主路径）。

## 4. 风险与缓解

| 风险 | 缓解 |
|------|------|
| Tauri raw IPC 在 Windows WebView2 上的大 payload 行为未知 | Phase B 先写 spike：128MB 分帧传输 benchmark，测通过后再接入 |
| 崩溃时机变化：dirty 保存 + 异步流水线可能丢最近笔触 | 保留退出路径（`appExitPersistence`）为同步等待保存完成 + `writeMode:'all'` 兜底；session 心跳/recovery 逻辑不动 |
| load 路径对整层 PNG 的隐性依赖 | A4 实施前先 grep 所有 `layerPngBytes` 消费点并逐一确认/迁移 |
| GPU 直读与绘画抢队列 | C1 限速参数化，绘画活跃（最近 200ms 有输入）时暂停 readback 提交 |
| Web 端（无 Tauri）回归 | 所有改动以 runtime 分支隔离；Web 保存路径本计划不动 |

## 5. 度量方案

- 前端：`performance.mark/measure` 包裹保存各阶段（snapshot / readback / transport / invoke roundtrip），输出到现有保存计时字段；PerformanceObserver 记录保存窗口内 longtask。
- Rust：沿用现有 `snapshotWriteMs / dirtyTileWriteMs / txCommitMs` 字段，新增 `binaryParseMs / zstdCompressMs`。
- 基线：实施前先在 4096×4096 / 4 层 / ~1000 脏 tile 场景录一次基线数据存入本文档附录。

## 6. 实施顺序与交付

A（1~2 天）→ B spike → B → C。每个 Phase 独立提交、独立验收，均需跑 `code-change-verification`（`pnpm check:all` + 入口链路回归测试）。代码实施委托 codex CLI（`codex-implement` skill），本计划即其输入。
