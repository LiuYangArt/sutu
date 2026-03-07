# #193 Web 端支持 Blender Bridge WebSocket 模式设计

## 背景

当前 Blender Bridge 桌面链路依赖 Rust/Tauri：

1. Blender 插件把帧发送到桌面 bridge runtime
2. Rust 侧通过 Tauri command / event 通知前端
3. 前端再从 Rust bridge cache 取图并落到 bridge 图层

这套链路在桌面版可行，但 Web runtime 不具备 `invoke/listen` 这一层宿主能力，因此网页端无法直接复用既有 bridge。

## 目标

为 Sutu Web 增加 Blender Bridge 的本地 WebSocket 接入能力，满足以下目标：

- 不改坏现有桌面 native/shm/tcp 链路
- Web 端可直接接收 Blender 单帧与低频流式 viewport 图像
- 用户不需要额外启动独立 relay 进程
- 前后端都保留后续协议扩展空间

## 非目标

- 不把桌面 Rust bridge 完整迁移到浏览器
- 不在本期引入鉴权、远程传输或跨机器连接
- 不追求高频实时视频流协议，当前只服务低频视口同步

## 方案概览

采用双入口结构：

- Desktop:
  `Blender plugin -> Rust bridge runtime -> Tauri event/command -> Frontend`
- Web:
  `Blender plugin -> Local WebSocket -> Frontend`

前端只在“帧进入前端之后”复用现有 bridge 落图能力，Web 路径绕开 Rust `bridge_cache_latest_frame_for_layer`，直接把 PNG 字节交给 `window.__loadLayerImages(...)`。

## 前端设计

### 1. Runtime 抽象

新增 `src/bridge/websocketBridgeRuntime.ts`，负责：

- 管理 websocket 连接、握手和重连
- 暴露统一状态 `BridgeRuntimeStatus`
- 解析 `hello_ack` 与 `frame` 消息
- 将 base64 PNG 解码为 `Uint8Array`

新增 `src/bridge/types.ts`，补充 WebSocket runtime 需要的状态与帧类型。

### 2. Web 与 Desktop 分流

- Tauri runtime 继续使用 Rust `bridge_get_status` / `bridge_set_config`
- Web runtime 改为 `getWebSocketBridgeRuntime()`
- 设置页新增 `bridge.websocketUrl`
- `App.tsx` 在 Web runtime 订阅 websocket 帧，收到后直接调用 `window.__loadLayerImages(...)`

### 3. 落图策略

Web 路径不再依赖 Rust cache，而是直接写 bridge 图层：

- 输入：PNG bytes
- 布局：沿用现有 bridge placement 逻辑，适配当前文档尺寸
- 输出：bridge layer 图像更新

## Blender 插件设计

### 1. Transport 模式

插件新增三种 transport：

- `native`：沿用原有桌面 bridge
- `websocket`：启动本地 WebSocket server，面向 Sutu Web
- `auto`：同时暴露两种入口，以当前活跃对端为准

### 2. WebSocket Server

新增 `bridge/websocket_server.py`：

- 监听 `127.0.0.1:<port>`
- 处理最小握手与单客户端会话
- 握手成功后立即返回 `hello_ack`
- 发送 `frame` 消息，携带 base64 PNG

### 3. 图像编码

新增 `bridge/png_codec.py`，用纯 Python 将 RGBA bytes 编码成 PNG，避免额外引入原生依赖。

### 4. Live Stream 状态

流式发送不能继续依赖 native `frame_sender.is_streaming`。插件需要维护独立的 live-stream 激活状态，让：

- 面板按钮状态
- depsgraph dirty 检测
- redraw timer
- draw callback 捕获

都能同时兼容 native 与 websocket transport。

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

### 选择 WebSocket 而不是 companion/relay

优点：

- MVP 改动小
- 用户启动成本低
- Web 端接入直接

代价：

- 协议管理分为 desktop / web 两条入口
- 本地 server 生命周期与插件状态耦合

### 选择 PNG 而不是保留原始 RGBA

优点：

- 浏览器端处理简单
- 跨实现一致性更高
- 规避二进制协议和端序细节

代价：

- 编码体积与 CPU 成本高于原始像素
- 当前更适合低频同步而非高帧率视频流

## 验证口径

### Web 端

- 设置页显示 `WebSocket URL`
- 启用连接后进入 `Listening/Connected`
- 收到 websocket 帧后能落到 bridge 图层

### Blender 插件

- `Send Viewport` 可向 Web 端发送单帧
- `Start Stream` 可进入流式状态并正确切换为 `Stop Stream`
- `auto` 模式下可根据活跃对端选择 transport

### 自动化

- Web 设置页功能测试
- WebSocket runtime 单元测试：握手、坏帧、断线恢复
- 插件侧至少通过 `python -m compileall`

## 后续可选演进

- 为 websocket 增加显式鉴权 token
- 增加二进制帧协议，减少 base64 体积
- 把 desktop / web transport 状态统一抽象成更清晰的 runtime contract
