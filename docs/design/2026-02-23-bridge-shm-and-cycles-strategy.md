# Blender Bridge：SHM 与 Cycles 策略文档

**日期**: 2026-02-23  
**适用范围**: `PaintBoard` + `sutu_blender_bridge`  
**关联**: `docs/plans/2026-02-23-issue-158-blender-bridge-v2-implementation-plan.md`

## 1. 直接结论

1. **SHM 方向建议继续推进**：控制面保持 TCP，数据面优先 SHM，失败自动回退 TCP+LZ4。  
2. **Cycles 需要显式降级策略**：`CYCLES + RENDERED` 不再沿用实时 viewport 抓帧口径，切到“Render Result 优先”的稳定路径。  
3. **Sutu 侧不再暴露 Link Mode**：Sutu 作为 listener 固定运行，连接模式只在 Blender 插件侧选择，避免双端语义冲突。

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

## 3. Cycles 策略

### 3.1 问题定义

在 `CYCLES + RENDERED` 场景，实时 viewport 抓帧常出现结果不完整、延迟过大或状态不稳定。  
现状插件主要基于 `GPUOffScreen.draw_view3d`/`active_framebuffer`，对 Cycles 不足够稳。

### 3.2 已有证据

1. 旧 `BlenderLayer` 明确提示：`Cycles is only supported in render result mode`。  
2. 旧插件在对应路径中使用 `bpy.ops.render.render(..., use_viewport=False)` 并通过 render handler 回传结果，说明其策略是“渲染结果优先”而非“实时 viewport 抓帧优先”。

### 3.3 官方 API 可用路径

1. `gpu.types.GPUOffScreen.draw_view3d`：适合 Viewport 实时采集。  
2. `bpy.ops.render.render` / `bpy.ops.render.opengl`：适合降级稳定链路。  
3. `bpy.app.handlers.render_write / render_cancel / render_complete`：可用于 render 生命周期回调与状态同步。

参考文档：

1. https://docs.blender.org/api/current/gpu.types.html  
2. https://docs.blender.org/api/current/bpy.ops.render.html  
3. https://docs.blender.org/api/current/bpy.app.handlers.html

### 3.4 推荐策略（分级）

1. **Level C1（默认）**  
   非 `CYCLES + RENDERED`：继续用当前实时抓帧链路（offscreen/active framebuffer）。

2. **Level C2（自动降级）**  
   `CYCLES + RENDERED`：切换到“Render Result 模式”：
   - 不追求实时每帧；
   - 采用事件触发 + 节流（例如 1~3 FPS 或 dirty settle 后单帧）；
   - 用 render handlers 回收结果并推送到 Sutu。

3. **Level C3（用户可见状态）**  
   插件 UI 明确显示当前在 `cycles_render_result` 模式，避免用户误判“实时预览”能力。

### 3.5 最小实现建议

1. 在 `operators/stream.py` 增加 engine/shading 检测：
   - `engine == 'CYCLES' && shading == 'RENDERED'` 进入 C2。
2. 新增 `bridge/cycles_capture.py`：
   - 管理 render 请求、handler 注册/反注册、失败重试。
3. 在 `frame_sender` 复用统一发送链路：
   - Cycles 结果统一转 RGBA bytes 后仍走 `FrameMeta + shm/tcp`。
4. 增加错误码与状态：
   - `E_CYCLES_RENDER_TIMEOUT`
   - `E_CYCLES_RENDER_CANCELLED`
   - 状态标签：`cycles_render_result`

### 3.6 验收口径

1. `CYCLES + RENDERED` 下，结果内容正确，稳定可复现。  
2. 非 Cycles 场景不回归（EEVEE/Material Preview 仍保持当前实时链路）。  
3. 切换引擎时状态可自动切换且无资源泄漏。  
4. 失败时错误提示可行动（超时、取消、输出路径不可用等）。

---

## 4. 传输链路与线程模型补充

### 4.1 WebSocket vs TCP/SHM（选型结论）

1. 本项目本机桥接链路不建议将数据主链路切换到 WebSocket。  
2. 在 `localhost` 场景，原生 TCP 的协议开销更低，且与当前 Bridge V2 framing 直接兼容。  
3. WebSocket 的主要价值是浏览器生态兼容，不是本场景性能上限。  
4. 推荐口径保持：
   - 控制面：TCP
   - 数据面：SHM 优先，TCP+LZ4 回退
   - 如需 WebSocket，仅作为调试/监控辅助通道

### 4.2 `Blender -> Rust -> Frontend` vs “直接发前端”

1. 推荐继续保持 `Blender -> Rust -> Frontend` 三段链路。  
2. 主要原因：
   - SHM 数据面需要原生层管理，前端无法直接承担等价能力；
   - Rust 端可做协议校验、解码、背压、回退和统一错误码；
   - 前端保留轻量 UI 消费可降低主线程抖动。
3. 优化方向不是“绕过 Rust”，而是“减少 Rust->Frontend 每帧往返调用”，优先采用事件驱动和批量/节流通知。

### 4.3 异步/多线程建议（防止卡主线程）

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

### 4.4 异步改造验收指标

1. 长时间推流（>=10 分钟）期间，UI 主线程无明显冻结。  
2. 心跳超时率接近 0，连接状态机无异常抖动。  
3. 高分辨率下丢帧可控且延迟稳定（优先低延迟而非无界积压）。  
4. 断开/重连后队列与线程资源可回收，无泄漏。

---

## 5. 测试清单增补

1. SHM
   - ring attach/read/close 单测；
   - slot 越界、长度不匹配、重连后重新 attach；
   - SHM 失败自动回退 TCP+LZ4。

2. Cycles
   - 引擎切换触发策略切换；
   - `render_write/cancel/complete` 生命周期测试；
   - 节流策略下帧率与稳定性验证。

3. E2E（手工）
   - 1080p、4K、透明背景、长时间推流（>=10 分钟）；
   - Windows/macOS 双平台各跑一轮。
