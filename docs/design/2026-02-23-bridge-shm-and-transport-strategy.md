# Blender Bridge：SHM 与传输线程策略文档

**日期**: 2026-02-23  
**适用范围**: `PaintBoard` + `sutu_blender_bridge`  
**关联**: `docs/plans/2026-02-23-issue-158-blender-bridge-v2-implementation-plan.md`

## 1. 直接结论

1. **SHM 方向建议继续推进**：控制面保持 TCP，数据面优先 SHM，失败自动回退 TCP+LZ4。  
2. **Sutu 侧不再暴露 Link Mode**：Sutu 作为 listener 固定运行，连接模式只在 Blender 插件侧选择。  
3. **不建议把主链路改为 WebSocket**：本机 `localhost` 场景下，WebSocket 不是性能上限方案。  
4. **链路保持 `Blender -> Rust -> Frontend`**：优化方向是减少每帧 IPC 往返，不是绕过 Rust。  
5. **Cycles 独立策略**：见 `docs/design/2026-02-23-bridge-cycles-capture-strategy.md`。

---

## 2. SHM 策略

### 2.1 当前状态

1. 协议已包含 `shm` 协商能力与 `frame_meta.shmSlot` 字段。  
2. Blender 插件侧已有共享内存 ring 基础能力：`bridge/shm_ring.py`、`bridge/frame_sender.py`。  
3. Sutu 侧当前仅做 `shm` 可用性门控，尚未接入真正的数据面读取；协商到 `shm` 时会报未启用路径。

### 2.2 目标

1. 在不改控制面协议的前提下，完成 SHM 数据面闭环。  
2. SHM 不可用或异常时自动回退到 TCP+LZ4，且会话不断开。  
3. 保持现有 inflight + ack 语义，避免高分辨率下内存堆积。

### 2.3 传输契约（MVP）

1. ring name 使用确定性规则：`sutu_bridge_v2_{port}`（与插件现状一致）。  
2. `frame_meta.transport=shm` 时：
   - `shmSlot` 必填；
   - `width/height/stride/pixelFormat/timestampMs` 必填；
   - payload 不再通过 socket 发送二进制 chunk。  
3. Sutu 按 `expected_bytes = stride * height` 读取 slot 前缀字节并做严格校验。  
4. 校验失败（slot 越界、长度不符、映射失效）按 `E_SHM_ATTACH_FAIL` 处理并触发回退。

### 2.4 分阶段落地

1. **Phase S1: Rust SHM Reader 最小可用**
   - 在 `src-tauri/src/bridge/transport_shm.rs` 增加 ring attach/read API；
   - 在 `runtime.rs` 的 `FrameMeta(transport=shm)` 分支接入 read -> pack -> cache -> ack。

2. **Phase S2: 连接生命周期稳定化**
   - 会话开始 attach，断开后 close；
   - slot_size 变化时允许重新 attach；
   - 失败只降级当前会话数据面，不直接打断连接控制面。

3. **Phase S3: 回退与可观测性**
   - `shm` 失败自动切 `tcp_lz4`；
   - 日志新增：`session_id`、`frame_id`、`transport`、`fallback_reason`。

4. **Phase S4: 性能门禁**
   - 1080p 与 4K 分别采样 CPU 占用、端到端延迟、丢帧率；
   - 明确“低于 TCP+LZ4”才默认开启 SHM。

### 2.5 验收口径

1. Windows/macOS 下可持续接收 `shm` 帧，连接稳定。  
2. 强制 SHM 失败时能自动回退 TCP+LZ4。  
3. `maxInflightFrames` 仍然有效，无明显内存增长。  
4. 导出链路和画布写入结果与 TCP+LZ4 保持一致。

---

## 3. 传输链路与线程模型补充

### 3.1 WebSocket vs TCP/SHM（选型结论）

1. 本项目本机桥接链路不建议将数据主链路切换到 WebSocket。  
2. 在 `localhost` 场景，原生 TCP 的协议开销更低，且与当前 Bridge V2 framing 直接兼容。  
3. WebSocket 的主要价值是浏览器生态兼容，不是本场景性能上限。  
4. 推荐口径保持：
   - 控制面：TCP
   - 数据面：SHM 优先，TCP+LZ4 回退
   - 如需 WebSocket，仅作为调试/监控辅助通道

### 3.2 `Blender -> Rust -> Frontend` vs “直接发前端”

1. 推荐继续保持 `Blender -> Rust -> Frontend` 三段链路。  
2. 主要原因：
   - SHM 数据面需要原生层管理，前端无法直接承担等价能力；
   - Rust 端可做协议校验、解码、背压、回退和统一错误码；
   - 前端保留轻量 UI 消费可降低主线程抖动。
3. 优化方向不是“绕过 Rust”，而是“减少 Rust->Frontend 每帧往返调用”，优先采用事件驱动和批量/节流通知。

### 3.3 异步/多线程建议（防止卡主线程）

1. Blender 侧：
   - 采集（依赖 Blender API）留在主线程；
   - 压缩与 socket 发送在后台线程；
   - 主线程只做“采集 + 入队”，队列满时执行 latest-wins 丢帧策略。
2. Sutu Rust 侧：
   - 保持 worker 线程模型；
   - 进一步拆分为 `I/O读取 -> 解码/解压 -> 缓存/事件` 三段有界队列；
   - 心跳与控制消息优先级高于大帧处理，避免心跳被帧处理阻塞。
3. Frontend 侧：
   - 避免每帧重计算/重解码；
   - 只消费必要元数据，图层更新采用合并刷新策略。

### 3.4 异步改造验收指标

1. 长时间推流（>=10 分钟）期间，UI 主线程无明显冻结。  
2. 心跳超时率接近 0，连接状态机无异常抖动。  
3. 高分辨率下丢帧可控且延迟稳定（优先低延迟而非无界积压）。  
4. 断开/重连后队列与线程资源可回收，无泄漏。

---

## 4. 测试清单增补

1. SHM
   - ring attach/read/close 单测；
   - slot 越界、长度不匹配、重连后重新 attach；
   - SHM 失败自动回退 TCP+LZ4。

2. 传输线程模型
   - 压缩/发送线程负载验证；
   - 心跳与大帧并发压力测试；
   - 长时推流资源回收与内存增长监控。

3. E2E（手工）
   - 1080p、4K、透明背景、长时间推流（>=10 分钟）；
   - Windows/macOS 双平台各跑一轮。

