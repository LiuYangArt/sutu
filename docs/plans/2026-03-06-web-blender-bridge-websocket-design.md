# Web 端 Blender Bridge WebSocket 模式设计

- 日期：2026-03-06
- 状态：Implemented
- 对应 Issue：#193
- 适用范围：`sutu` Web 端、`sutu-blender-bridge` Blender 插件

## 直接结论

针对当前 Sutu Web 的目标，最合适的方案不是把桌面版 Rust/Tauri bridge 强行搬进浏览器，而是新增一条面向网页端的 `WebSocket` 传输链路：

- Desktop：继续保留 `Blender plugin -> Rust bridge runtime -> Tauri event/command -> Frontend`
- Web：新增 `Blender plugin -> Local WebSocket -> Frontend`

前端只统一“桥接帧落图结果”，不强行统一底层传输实现。

## 背景

当前桌面版 Blender Bridge 能工作，依赖的是这条链路：

1. Blender 插件把帧发送到桌面 bridge runtime
2. Rust 侧通过 Tauri command / event 通知前端
3. 前端再通过 Rust bridge cache 取图并落到 bridge 图层

这条路径在 Web runtime 下不成立，主要有两个原因：

1. 浏览器环境不具备 `invoke/listen` 这类 Tauri command / event 能力。
2. 现有 bridge 落图逻辑不只是“收事件”，还依赖 Rust 的 `bridge_cache_latest_frame_for_layer` 等缓存与预处理能力。

因此 Web 端不能只把“事件入口”改成 WebSocket，还必须把“桥接帧如何进入画布”拆成桌面路径和 Web 路径。

## 调研结论

前端已有一套适合 Web 路径复用的落图能力：

- `window.__loadLayerImages(...)`

它已经能把编码图像或 PNG bytes 直接写入图层。因此 Web 版 Blender Bridge 不需要复刻 Rust 的“最新帧缓存接口”，只要把 WebSocket 收到的编码图像直接交给前端图层导入能力即可。

这也是本设计的核心：

- Desktop 继续走 Rust bridge cache
- Web 直接走 `WebSocket -> __loadLayerImages(...)`

## 目标

### 功能目标

1. 让 Blender 能把 viewport 单帧和低频流式结果发送到网页端 Sutu。
2. 不影响现有桌面 bridge 的 native/shm/tcp 路径。
3. 不要求用户额外启动独立 relay 进程。
4. 保留未来扩展协议和鉴权的空间。

### 非目标

1. 本期不把桌面 Rust bridge 迁移到浏览器。
2. 本期不追求高帧率视频流协议。
3. 本期不引入远程传输或跨机器连接。
4. 本期不统一桌面与 Web 的底层 transport 实现。

## 方案概览

### 前端

新增 `src/bridge/websocketBridgeRuntime.ts` 与 `src/bridge/types.ts`：

- 管理 websocket 连接、握手、断线重连
- 统一产出 `BridgeRuntimeStatus`
- 解析 `hello_ack` / `frame`
- 将 base64 PNG 解码为 `Uint8Array`

运行时分流策略：

- Tauri runtime：继续使用 `bridge_get_status` / `bridge_set_config`
- Web runtime：改为 `getWebSocketBridgeRuntime()`

设置页新增 `bridge.websocketUrl`，`App.tsx` 在 Web runtime 下订阅 websocket 帧，收到后直接调用 `window.__loadLayerImages(...)` 更新 bridge 图层。

### Blender 插件

插件新增三种 transport：

- `native`：沿用原有桌面 bridge
- `websocket`：启动本地 WebSocket server，面向 Sutu Web
- `auto`：同时暴露两种入口，以当前活跃对端为准

新增 `bridge/websocket_server.py`：

- 监听 `127.0.0.1:<port>`
- 处理最小握手和单客户端会话
- 握手成功后发送 `hello_ack`
- 按 `frame` 消息发送 base64 PNG

新增 `bridge/png_codec.py`，使用纯 Python 将 RGBA bytes 编码成 PNG，避免额外引入原生依赖。

### Live Stream 状态

实时推流不能继续依赖 native `frame_sender.is_streaming`。插件内需要维护独立的 live-stream 激活状态，统一驱动：

- 面板按钮状态
- depsgraph dirty 检测
- redraw timer
- draw callback 捕获

这样 `native` 和 `websocket` transport 都能进入同一套 live-stream gate。

## 协议草案

### Client -> Server

```json
{
  "type": "hello",
  "protocolVersion": 1,
  "clientName": "sutu_web"
}
```

### Server -> Client: 握手确认

```json
{
  "type": "hello_ack",
  "accepted": true,
  "serverVersion": "x.y.z",
  "selectedTransport": "websocket"
}
```

### Server -> Client: 帧

```json
{
  "type": "frame",
  "frameId": 12,
  "width": 1280,
  "height": 720,
  "timestampMs": 1741276800000,
  "mimeType": "image/png",
  "imageData": "<base64 png>"
}
```

## 风险与权衡

### 选择 WebSocket 而不是独立 relay / companion

优点：

- 用户启动成本低
- 实现链路短，MVP 收益高
- 更符合当前低频 viewport 同步场景

代价：

- desktop / web 形成两条入口
- 插件端承担更多本地连接生命周期管理

### 选择 PNG 而不是原始 RGBA 或更复杂二进制协议

优点：

- 浏览器端处理简单
- 跨实现一致性更高
- 可以直接复用前端图层导入能力

代价：

- 编码体积和 CPU 开销高于原始像素
- 当前更适合低频同步而非高帧率视频流

## 验证口径

### Web 端

- 设置页显示 `WebSocket URL`
- 启用连接后可进入 `Listening / Connected`
- 收到 websocket 帧后能更新 bridge 图层

### Blender 插件

- `Send Viewport` 可向 Web 端发送单帧
- `Start Stream` 可进入流式状态并切换为 `Stop Stream`
- `auto` 模式下可根据活跃对端选择 transport

### 自动化

- Web 设置页功能测试
- WebSocket runtime 单元测试：握手、坏帧、断线恢复
- 插件侧至少通过 `python -m compileall`

## 当前落地结果

当前实现已经满足本期 MVP：

- Web 端支持独立 websocket bridge runtime
- Blender 插件支持 `WebSocket / Auto`
- 单帧发送与流式发送都已联通
- websocket live-stream 状态已从 native sender 状态机解耦

## 后续可选演进

- 增加显式鉴权 token
- 把 base64 文本帧替换为二进制帧协议
- 进一步统一 desktop / web 的 runtime contract
