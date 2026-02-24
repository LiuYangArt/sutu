# Blender Bridge：SHM 与传输线程策略文档（可实施版 v2）

**日期**: 2026-02-23（2026-02-24 状态更新）  
**适用范围**: `sutu` + `sutu_blender_bridge`  
**关联**:
1. `docs/plans/2026-02-23-issue-158-blender-bridge-v2-implementation-plan.md`
2. `docs/design/2026-02-23-bridge-cycles-capture-strategy.md`

blender 插件仓：`F:\CodeProjects\sutu_blender_bridge`

## 1. 直接结论（修订）

1. **SHM 继续推进**：控制面保持 TCP + MessagePack，数据面优先 SHM，失败回退 TCP+LZ4。  
2. **回退策略分层**：  
   - MVP（本阶段）采用“**会话级回退**”：SHM 失败后触发重连并优先协商 TCP+LZ4；  
   - v1.1 才做“**会话内无断流切换**”（需要新增 `transport_switch` 协议消息）。  
3. **保持 `Blender -> Rust -> Frontend`**：优化重点是减少 Rust->Frontend 每帧 IPC，而不是绕过 Rust。  
4. **不改 WebSocket 主链路**：`localhost` 场景下，TCP/SHM 仍是性能与复杂度更优解。  
5. **Cycles 独立处理**：按 `bridge-cycles-capture-strategy.md` 执行，不混入本文件实时链路决策。

---

## 2. 当前状态与完成情况（2026-02-24）

### 2.1 已完成（代码已落地）

1. 协议已具备 `transport=shm|tcp_lz4` 与 `frame_meta.shmSlot` 字段。  
2. Rust 已实现 `transport_shm attach/read_slot/close`，并接入 `FrameMeta(transport=shm)` 数据面。  
3. 插件侧已实现 `shm_ring_v1` header（24 bytes）与 seq 一致性写入。  
4. ring 命名已固定为 `sutu_bridge_v2_{port}_{slot_size}`，`slot_count=4`。  
5. 会话级回退已打通：`E_SHM_ATTACH_FAIL -> Recovering -> 冷却窗口优先 tcp_lz4`。  
6. Windows 下已修复 Python SHM 与 Rust 打开语义兼容（raw mapping attach）。
7. Bridge 实时链路已切到低延迟缓存策略：`bridge_cache_latest_frame_for_layer` 使用 `image/x-rgba`（不做每帧 LZ4 压缩）。
8. Bridge 前端已新增 `BridgeLoadBreakdown` 日志，可拆分 `fetch/decompress/render/thumbnail/markDirty/composite`。
9. Bridge 缓存支持按目标显示尺寸降采样（`preferredWidth/preferredHeight`），用于减少单帧搬运字节量。

### 2.2 未完成 / 后续项

1. **会话内无断流切换**（`TransportSwitch`）未实现，仍是会话级回退。  
2. **S5 性能门禁**未完成：尚未形成 `1080p/4K` 的 SHM vs TCP+LZ4 对比报告（CPU/p95/丢帧）。  
3. **跨阶段时延可观测性**部分完成：已新增 frontend `BridgePerf` 日志（单帧 + 5s 窗口 `avg/p95/max`），但尚未沉淀自动 benchmark 报告。  
4. 当前 frontend console 的 `BridgeTrace` 偏流程日志，读起来不直观，不是性能指标日志。

### 2.3 关键问题直答（针对当前联调）

1. **Blender 发送 / Sutu 接收是否有多线程或异步优化？**  
   - 有基础优化：Blender 采集在主线程，网络发送在 `BridgeClient` worker 线程；Rust 侧是 bridge worker 线程；Frontend 侧是事件队列 latest-wins 合并消费。  
   - 但还没有做到 Rust 三段流水线（`I/O -> 解码/读取 -> 缓存/事件`）并行化。  
2. **是否已经有 SHM 后的 benchmark？**  
   - 还没有完整 benchmark 报告，S5 仍未完成。  
3. **是否已经能在 console 看到端到端分段耗时？**  
   - 目前不能。已有的是流程日志和帧元信息，不是统一分段耗时统计（无 `p50/p95` 聚合）。

---

## 3. `shm_ring_v1` 传输契约（MVP 冻结）

### 3.1 Ring 命名与容量规则

1. ring name 改为确定性规则：`sutu_bridge_v2_{port}_{slot_size}`。  
2. `slot_size = SHM_HEADER_BYTES + stride * height`。  
3. `slot_count` 固定为 `4`（`maxInflightFrames + 1`），避免常态覆盖未确认帧。  
4. 分辨率/stride 变化导致 `slot_size` 变化时，发送端重建 ring，接收端重新 attach。

### 3.2 Slot Header（固定 24 bytes）

`SHM_HEADER_BYTES = 24`，小端序：

1. `seq: u32`（偶数=提交完成，奇数=写入中）  
2. `payload_len: u32`（必须等于 `stride * height`）  
3. `frame_id: u64`  
4. `timestamp_ms: u64`

### 3.3 写入/读取一致性规则

1. Writer：
   - 写入开始前将 `seq` 置为奇数；
   - 写 header（除 `seq` 外字段）+ payload；
   - 完成后将 `seq` 置为下一个偶数。  
2. Reader：
   - 读取 `seq1`，若为奇数则重试；
   - 读取 header+payload；
   - 再读 `seq2`，仅当 `seq1 == seq2` 且为偶数才认为成功。  
3. 任一校验失败（slot 越界/长度不符/seq 不一致/映射失效）返回 `E_SHM_ATTACH_FAIL`。

### 3.4 `FrameMeta(transport=shm)` 约束

1. `shmSlot` 必填。  
2. `width/height/stride/pixelFormat/timestampMs` 必填。  
3. `chunkSize` 必须为 `null`。  
4. payload 不通过 socket 发送二进制 chunk。

---

## 4. 回退策略（MVP 与后续）

### 4.1 MVP：会话级回退（本次交付）

1. 当 SHM 读取失败时：  
   - Rust 记录 `fallback_reason=E_SHM_ATTACH_FAIL`；  
   - 结束当前会话并进入 `Recovering`；  
   - 在一个短冷却窗口内（如 30s）暂时禁用 SHM 协商，优先选 `tcp_lz4`。  
2. 目标是“自动恢复且无需用户干预”，不承诺该次会话完全无断流。

### 4.2 v1.1：会话内切换（后续增强）

1. 新增控制消息 `TransportSwitch`（或等价机制）。  
2. 允许当前 session 内从 `shm -> tcp_lz4` 热切换并保持 socket 会话。  
3. 该项不作为 MVP 验收门槛。

---

## 5. 分阶段实施（S1-S5）

### S1 Rust SHM Reader 最小闭环

**状态**：已完成  

1. 在 `src-tauri/src/bridge/transport_shm.rs` 实现：`attach/read_slot/close`。  
2. 在 `runtime.rs` 的 `FrameMeta(transport=shm)` 分支接入：`read -> 校验 -> pack -> cache -> ack`。  
3. 补充平台适配层（Windows/macOS），并在断连时确保资源释放。

### S2 插件 SHM Header 与重建策略

**状态**：已完成  

1. `bridge/shm_ring.py` 写入 `shm_ring_v1` header。  
2. `bridge/frame_sender.py` 按 `slot_size` 生成 ring name 并处理重建。  
3. 明确 `slot_count=4`，与 Rust 常量一致。

### S3 回退与状态机打通

**状态**：部分完成（MVP 部分完成）  

1. Rust 增加 SHM 失败冷却与协商降级策略。  
2. `degraded` 字段在发生回退时必须可观测。  
3. 日志统一输出：`session_id`、`frame_id`、`transport`、`fallback_reason`。

补充说明：当前已具备回退日志与错误回传，但尚未实现会话内热切换。

### S4 Frontend 消费优化

**状态**：已完成（按 MVP 口径）  

1. 保持事件驱动，减少每帧 IPC 往返。  
2. 图层刷新保持合并策略，避免主线程抖动放大。  
3. 仅消费必要元数据，不在前端重复解码/重组大块像素。

### S5 性能门禁

**状态**：未完成  

1. 1080p 与 4K 分别采集：CPU、端到端延迟、丢帧率。  
2. 默认启用 SHM 的前提：`p95 延迟 <= tcp_lz4` 且 `CPU 不高于 tcp_lz4`。  
3. 若不满足门禁，默认回退到 `tcp_lz4`，SHM 保留实验开关。

---

## 6. 线程模型建议

### 6.1 Blender 侧

**现状**：已部分落地  

1. 采集（依赖 Blender API）留主线程。  
2. socket 发送/心跳/重连在后台 worker 线程；采集仍在主线程回调。  
3. 队列满执行 latest-wins 丢帧，禁止无界积压。

### 6.2 Rust 侧

**现状**：已部分落地  

1. 维持 worker 主模型。  
2. 当前尚未拆分为 `I/O -> 解码/读取 -> 缓存/事件` 三段并行队列。  
3. 心跳与控制消息优先级高于大帧处理。

### 6.3 Frontend 侧

**现状**：已落地  

1. 保持队列合并消费最新帧。  
2. 避免每帧触发重计算链路。  
3. 画布更新采用批量刷新策略。

---

## 7. 验收口径（MVP）

1. Windows/macOS 下可持续接收 SHM 帧，连接稳定。  
2. 强制制造 SHM 失败时，系统自动恢复并降级到 TCP+LZ4（允许一次会话重连）。  
3. `maxInflightFrames` 生效，无明显内存增长。  
4. 导出链路与画布结果和 TCP+LZ4 路径一致。  
5. 长时推流（>=10 分钟）期间，主线程无明显冻结、无线程/句柄泄漏。

---

## 8. 测试清单增补

### 8.1 SHM 单测/集成测

1. ring attach/read/close。  
2. slot 越界、payload 长度不匹配、seq torn 校验失败。  
3. 分辨率变化导致 `slot_size` 变化后的重建与重挂载。  
4. SHM 失败后会话级降级到 TCP+LZ4。

### 8.2 线程与稳定性

1. 心跳与大帧并发压力测试。  
2. 长时推流资源回收与内存增长监控。  
3. 断开/重连后队列、socket、SHM 资源可回收。

### 8.3 E2E（手工）

1. 1080p、4K、透明背景、长时间推流（>=10 分钟）。  
2. Windows/macOS 双平台各跑一轮。  
3. 手动注入 SHM 故障，验证自动降级与恢复时延。

---

## 9. 可观测性现状（回答“console 是否已有阶段耗时”）

### 9.1 当前已有

1. Blender 侧可看到：ring 创建、`frame_meta(shm)` 推进、错误码。  
2. Rust 侧可看到：`fallback_reason`、回退/降级状态日志。  
3. Frontend 侧 `BridgeTrace` 可看到：事件入队、队列消费、apply start/done。
4. Frontend 侧 `BridgePerf` 可看到：  
   - 单帧分段耗时：`e2e / b2r / r2f / queue / apply`；  
   - 5 秒窗口摘要：`samples + avg/p95/max`（样本数足够时）。

### 9.2 当前没有（重点）

1. **没有自动化基准报告**：当前是开发期 console 观测，尚未形成可归档的 benchmark 工具链。  
2. **没有跨平台统一口径报表**：还未输出到文件/面板，也未形成 CI 门禁。  
3. 当前时间戳主要用 wall-clock 毫秒，精度与时钟漂移容忍度有限（适合联调，不是最终严谨测量链路）。

### 9.3 结论

目前 frontend console 已可直观看到单帧与窗口级分段耗时；下一步是把这套观测固化为可复现 benchmark 与门禁阈值。

### 9.4 日志速读（按当前常见日志）

1. `[SutuBridge] shm ring ready name=... slot_count=... slot_size=...`  
   - Blender 端：SHM ring 已创建/就绪。  
2. `[SutuBridge] shm frame_meta frame_id=... slot=...`  
   - Blender 端：该帧已写入 SHM，并通过控制面发出 `frame_meta`。  
3. `[SutuBridge][E_SHM_ATTACH_FAIL] failed to read shm slot ... os error 2`  
   - Rust 端：按 `frame_meta` 去 attach ring 失败（通常是 ring 名称/生命周期不匹配或重建窗口竞态）。  
4. `bridge session marked for shm cooldown fallback` / 面板显示 `recovering`  
   - Rust 端：进入 SHM 冷却并触发会话级回退。  
5. 面板显示 `transport: tcp_lz4`  
   - 回退成功，当前会话改走 TCP+LZ4。  
6. `[BridgeTrace] received bridge-frame-ready event -> queued -> drain queue -> apply frame done`  
   - Frontend 端：事件收到、排队、消费并最终绘制完成（这是流程，不是分段耗时）。

---

## 10. 下一步建议（S5 前置最小方案）

1. Blender 发送 `timestamp_ms`（已存在）并新增 `send_monotonic_ns`（可选）。  
2. Rust 在 `frame_meta` 解析成功时记录 `recv_monotonic_ns`，发 `bridge-frame-ready` 时一并携带。  
3. Frontend 现已输出单帧分段耗时：
   - `blender->rust`
   - `rust->frontend-event`
   - `frontend-queue-wait`
   - `frontend-apply`
   - `end-to-end`
4. 进一步将摘要从 console 升级为可导出 benchmark（按 1080p/4K、shm/tcp_lz4 双轨记录）。

---

## 11. 非目标（本文件不处理）

1. WebSocket 主链路替换。  
2. Cycles 采集策略细节（由独立文档负责）。  
3. Bridge 业务功能扩展（live/animation/nav）。
