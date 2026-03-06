# Web 端 Blender Bridge WebSocket 模式设计

- 日期：2026-03-06
- 状态：Proposed
- 适用范围：`sutu` Web 端、`sutu-blender-bridge` Blender 插件

## 直接结论

针对当前 Sutu 的 Web 目标，推荐为 Blender Bridge **新增一条面向网页端的 `WebSocket` 传输模式**，而不是尝试把现有桌面桥接链路直接搬到浏览器里。

最终建议采用“双入口、同结果”的结构：

- **桌面端**继续保留现有 `Rust bridge -> Tauri event -> Frontend` 链路，不回退、不重构主通路。
- **Web 端**新增 `Blender plugin -> WebSocket -> Frontend` 链路，绕过 `Rust/Tauri` 依赖。
- 前端画布层只统一“桥接帧落图结果”，不强行统一底层传输实现。

这是当前阶段性价比最高的方案。原因很简单：Blender 侧发送频率并不高，主要是 viewport 变化后做一次同步，并不是需要 60fps 级实时流。对这种低频同步场景，`WebSocket + encoded image payload` 的实现复杂度更低、用户心智更清晰，也更适合浏览器运行时。

## 背景与问题定义

当前项目的 Blender Bridge 能在桌面版工作，是因为它依赖一条明显的 Tauri/Rust 链路：

`Blender -> Rust bridge runtime -> Tauri event/command -> React canvas`

这条链路在 Web 端不成立，主要有两个原因：

### 1. Web runtime 不具备 Tauri command/event 能力

当前 Web 平台适配器中，`command.invoke`、`command.listen`、`command.createChannel` 都被明确标记为 unsupported：

- `src/platform/adapter/web/index.ts`

这意味着所有依赖 `invoke/listen` 的 bridge 功能，在浏览器里都会直接断掉。

### 2. 当前 bridge 逻辑不只是“监听事件”，还依赖 Rust 做缓存与落图准备

现有前端中的 bridge 相关逻辑包含以下几类 Tauri-only 调用：

- `src/components/SettingsPanel/BridgeSettings.tsx`
  - 读取 bridge 状态依赖 `invoke('bridge_get_status')`
- `src/App.tsx`
  - 启动同步 bridge 配置依赖 `invoke('bridge_set_config')`
  - bridge 帧接收依赖 `listen('bridge-frame-ready', ...)`
  - bridge 帧真正落图时，还会调用 `invoke('bridge_cache_latest_frame_for_layer')`

这里最关键的一点是：**Web 端缺失的不只是事件入口，还缺失 Rust 缓存帧和为图层落图做预处理的那一层能力。**

所以这次改造不能只做“把事件监听改成 WebSocket”；还需要把“桥接帧如何进入画布”从 Tauri 独占改成可扩展的双路径。

## 调研结论

虽然 Web 端没有 Rust bridge，但前端其实已经有一块可以直接复用的能力：

- `src/components/Canvas/useGlobalExports.ts`
  - `window.__loadLayerImages(...)`

这套导出接口已经支持把以下数据直接写入图层：

- `imageData`（data URL / base64 encoded image）
- `pngBytes`（`Uint8Array` / `ArrayBuffer`）
- 编码图像（注释中明确写了 PNG/WebP）
- 以及 raw RGBA 数据

对应测试也覆盖了 legacy base64 路径：

- `src/components/Canvas/__tests__/useGlobalExports.test.ts`

这说明 Web 版 Blender Bridge **没有必要复刻 Rust 的“最新帧缓存接口”**。只要 WebSocket 收到的是一张编码后的图像，以及必要的 layer/placement metadata，前端就可以直接调用 `__loadLayerImages` 完成落图。

这也是本设计的核心：**Web 版 bridge 直接对接前端图层导入能力，而不是模拟 Rust bridge 内部实现。**

## 目标

### 功能目标

1. 支持 Blender 将低频 viewport 结果发送到网页端 Sutu。
2. 用户不需要额外理解 Tauri/Rust 运行时。
3. 用户不需要手动启动独立 relay 进程即可完成 MVP 使用。
4. Web 端能把 bridge 图像稳定更新到指定图层，形成连续工作流。
5. 不影响现有桌面 bridge 行为与性能。

### 非目标

1. 本阶段**不追求实时连续流媒体级同步**。
2. 本阶段**不统一桌面与 Web 的底层传输实现**。
3. 本阶段**不引入新的云中继服务**。
4. 本阶段**不强求 PSD/复杂元数据双向编辑协议**。

## 方案对比

### 方案 A：Blender 插件直接新增 WebSocket 模式（推荐）

效果：

- Blender 插件直接起一个本地 `WebSocket server`，或主动连接本地 Web 客户端约定地址。
- 网页端 Sutu 直接通过 `WebSocket` 收帧。
- 收到后前端直接调用 `__loadLayerImages` 写入目标图层。

优点：

- 结构最短，用户心智简单。
- 不需要额外安装或启动 relay 程序。
- 很符合当前“低频发送一张 viewport 图”的实际使用方式。
- 改造边界清晰：插件一侧新增 transport，Web 前端一侧新增 frame source。

缺点：

- 需要处理浏览器环境下本地 `ws://127.0.0.1` 连接的兼容性问题。
- 插件端需要承担一部分协议与连接生命周期管理。

### 方案 B：新增独立本地 relay / companion 程序

效果：

- Blender 插件仍按原思路发给本地 relay。
- relay 再把数据转给 Web 端。

优点：

- 可把协议、鉴权、转码能力集中到一个独立组件。
- 长期更利于扩展到多应用桥接。

缺点：

- 用户需要额外启动一个本地进程，使用门槛明显上升。
- 对当前低频场景来说，工程收益不如复杂度增长快。
- 会把“网页也能用 Blender Bridge”这个目标延后。

### 方案 C：直接复刻现有 Rust bridge 到浏览器侧

效果：

- 尝试在 Web 上模拟现有 `bridge_get_status / bridge_cache_latest_frame_for_layer / bridge-frame-ready` 体系。

优点：

- 表面上看似统一。

缺点：

- 本质上是在浏览器里模仿 Tauri 运行时，收益很低。
- 容易引入大量兼容层与概念债务。
- 不符合当前 Web 端的自然能力边界。

### 决策

选择 **方案 A**。

理由：

- 与现有真实使用频率匹配；
- 工程边界最清晰；
- 能最快打通 Web 端 MVP；
- 不会干扰桌面 bridge 主链路。

## 总体设计

### 设计原则

1. **桌面链路不动**：已有 Rust/Tauri bridge 继续作为桌面默认实现。
2. **Web 单独接入**：浏览器不承担 Rust/Tauri 兼容职责。
3. **入口抽象，落图复用**：抽象 bridge frame source，但尽量复用已有画布落图能力。
4. **先简单再优化**：MVP 先支持低频单帧同步，再考虑协议压缩、鉴权、自动发现等增强。

### 推荐架构

#### Desktop

`Blender -> Rust bridge -> Tauri event -> Tauri frame applier -> Canvas`

#### Web

`Blender plugin -> WebSocket -> Web frame source -> Web frame applier -> __loadLayerImages -> Canvas`

两条路径共享“结果层”，即最终都把 bridge 图像写入文档图层；但不强制共享中间传输实现。

## 前端改造建议

### 1. 抽象 `BridgeFrameSource`

建议把当前依赖 Tauri 事件的 bridge 接收逻辑抽象成统一接口，例如：

- `TauriBridgeFrameSource`
- `WebSocketBridgeFrameSource`

职责建议如下：

- 负责连接建立、断开、重连、状态上报
- 负责把外部桥接消息转换成统一的前端 `BridgeFrameEnvelope`
- 不负责画布写入

这样做之后，桌面与 Web 的差异被限制在“如何拿到桥接帧”这一层，而不是蔓延到整个 App 生命周期。

### 2. 拆分当前 `applyBridgeFrameToLayer`

当前 bridge 落图逻辑里混入了 Rust 专属缓存调用，因此建议拆成双路径：

- `applyTauriBridgeFrameToLayer(...)`
- `applyWebBridgeFrameToLayer(...)`

其中：

- `applyTauriBridgeFrameToLayer` 继续保留 `bridge_cache_latest_frame_for_layer` 这类现有能力，确保桌面行为零回归。
- `applyWebBridgeFrameToLayer` 不再依赖 Rust，而是直接把收到的图像字节或 data URL 喂给 `window.__loadLayerImages(...)`。

这一步是 Web 版 bridge 能否快速落地的关键。如果继续把“缓存最新帧”作为统一前提，Web 端只会被迫为桌面历史实现背负额外兼容债。

### 3. Bridge 设置页改造成“按 runtime 降级”

当前 `BridgeSettings` 直接读取 `bridge_get_status`。Web 上这显然不可用。

建议改成：

- 桌面 runtime：继续显示 native bridge 配置与状态。
- Web runtime：显示 WebSocket 连接状态、端口、连接地址、最近一帧时间、错误信息。
- UI 层沿用同一块设置面板，但内部根据 runtime 显示不同字段。

这样能保证用户看到的仍然是“Bridge 设置”，而不是被迫理解两套割裂入口。

## 协议设计（MVP）

### 建议传输格式

考虑到当前是低频同步场景，MVP 推荐优先选择**简单协议**，而不是一开始就做复杂二进制 framing。

推荐第一版使用：

- `JSON metadata + base64 encoded image`

例如概念上可包含：

- `type`: `frame`
- `documentHint`: 可选，目标文档标识
- `layerId`: 可选，目标 bridge layer 标识
- `layerName`: 可选，默认图层名
- `mimeType`: `image/webp` 或 `image/png`
- `imageDataBase64`: 编码图像内容
- `offsetX` / `offsetY`
- `drawWidth` / `drawHeight`
- `viewportMeta`: 可选，视角/相机/时间戳信息

### 为什么 MVP 不先做二进制协议

因为当前约束非常明确：

- 发送不频繁
- 单次发送可以接受少量冗余
- 首要目标是打通流程，不是榨干吞吐

在这个前提下，base64 的额外开销是可以接受的，但能显著降低 Blender 插件端和 Web 端的联调复杂度。等 MVP 稳定后，再演进到：

- `binary frame + JSON header`
- 或 `ArrayBuffer payload + sidecar metadata`

### 图像编码建议

- **首选**：`WebP`
  - 体积通常更友好，适合频繁 viewport 快照
- **回退**：`PNG`
  - 编码与兼容心智最稳定

如果 Blender 侧实现上 `WebP` 成本偏高，MVP 可先统一 `PNG`，后续再补 `WebP`。

## 数据流设计

### Web 路径

1. 用户在 Blender 中触发 bridge 同步（例如 viewport 操作结束后）。
2. Blender 插件按 `transport=websocket` 将当前图像和 metadata 发给本地 WebSocket 通道。
3. Sutu Web 中的 `WebSocketBridgeFrameSource` 收到消息并解析为统一 envelope。
4. 前端根据 bridge layer 策略找到或创建目标图层。
5. `applyWebBridgeFrameToLayer` 调用 `window.__loadLayerImages(...)` 将 encoded image 写入图层。
6. 文档状态更新，图层缩略图与画布渲染一起刷新。

### Desktop 路径

桌面版保持原样，不因为 Web 引入新协议而改动主链路。

## 图层策略建议

MVP 建议采用“单 bridge layer 持续覆盖更新”策略：

- 首次收到 Blender frame 时创建 bridge 图层
- 后续同一会话的 frame 默认覆盖该图层
- 用户可手动复制/栅格化/重命名留档

这样可以避免每次同步都新增图层，减少图层面板噪音，也更符合“把 Blender 视图当参考层/输入层”的使用心智。

## 连接策略建议

### Blender 插件 transport 枚举

建议 Blender 插件侧新增：

- `native`
- `websocket`
- `auto`

行为建议：

- `native`：沿用桌面原链路
- `websocket`：显式面向网页端
- `auto`：后续根据运行目标自动切换；MVP 阶段可以先只暴露前两者，把 `auto` 留到下一阶段

### 是否需要独立 relay

本阶段建议：**不需要作为默认方案引入独立 relay**。

理由：

- 用户发送频率低
- 插件已有多 transport 心智基础
- 额外本地进程会明显提高使用成本

如果后续出现下面这些需求，再考虑独立 companion：

- 高频流式预览
- 多实例分发
- 局域网桥接
- 统一鉴权、日志、诊断、自动发现

## 风险与约束

### 1. 浏览器安全策略

最需要尽早验证的是：**当 Sutu Web 运行在 HTTPS 页面下时，浏览器是否允许直接连接本地 `ws://127.0.0.1`。**

这件事不能只靠经验判断，必须做真实浏览器验证。若受限，可能需要以下替代路径之一：

- 插件/companion 提供 `wss://127.0.0.1`
- Web 预览环境使用允许的本地开发入口
- 桌面壳层/Web 壳层提供受信任桥接能力

这个风险不改变总体方案判断，但会影响最终上线形态。

### 2. 本地端口占用与发现

MVP 可以先用固定端口或用户手填端口；后续再考虑：

- 自动发现
- 冲突回退
- 多实例隔离

### 3. 鉴权

MVP 如果只绑定 `127.0.0.1`，风险已经相对可控；但长期建议补上：

- 会话 token
- origin 校验
- 连接确认提示

### 4. 大图内存占用

虽然当前频率低，但大型 viewport 图像依旧可能带来明显内存峰值。需要在实现阶段关注：

- 单帧大小上限
- 解码失败处理
- 超大图时的用户提示

## 验收标准

### MVP 验收

1. Blender 插件切换到 `websocket` 模式后，可以把 viewport 图像发送到 Sutu Web。
2. Sutu Web 可以在不依赖 Tauri/Rust 的前提下接收并显示 bridge 图像。
3. 首次同步自动创建 bridge 图层；后续同步默认更新同一图层。
4. 图层缩略图、主画布显示与文档状态保持一致。
5. 桌面端现有 bridge 不因本次改动退化。

### 回归要求

1. 桌面版 `bridge-frame-ready` 路径保持可用。
2. `BridgeSettings` 在桌面与 Web 上都能显示正确状态，不出现 runtime 错位。
3. `__loadLayerImages` 的 Web bridge 新路径至少补一个集成测试，验证 encoded image 导入成功。

## 分阶段落地

### Phase 1：WebSocket MVP

目标：最短路径打通 Web 端 bridge。

范围：

- Blender 插件新增 `websocket` transport
- 前端新增 `WebSocketBridgeFrameSource`
- 前端新增 `applyWebBridgeFrameToLayer`
- Web bridge 直接复用 `__loadLayerImages`
- 设置页最小可用状态展示

### Phase 2：统一模型与 UX 收口

目标：减少双路径心智差异。

范围：

- 抽象统一 `BridgeFrameEnvelope`
- 整理 bridge 状态模型
- 增加 `auto` transport
- 增加错误提示、重连提示、最近同步时间等 UX

### Phase 3：性能与协议增强

目标：为更复杂桥接能力铺路。

范围：

- 视情况引入 binary payload
- 更优编码策略
- token/origin 安全增强
- 如果确有必要，再评估 companion / relay

## 对实现范围的最终判断

这次改造**确实需要改前端 bridge 接入层**，但**不需要重写整套画布**。

最准确的表述应该是：

- 不是“把桌面 bridge 硬搬到 Web”
- 而是“让 bridge 入口从 Rust/Tauri 独占，演进为桌面和 Web 双入口”
- 同时让 Web 路径直接落到现有图层导入能力上

这样改，风险最可控，改动边界也最清晰。

## 参考实现位置

- `src/platform/adapter/web/index.ts`
- `src/components/SettingsPanel/BridgeSettings.tsx`
- `src/App.tsx`
- `src/components/Canvas/useGlobalExports.ts`
- `src/components/Canvas/__tests__/useGlobalExports.test.ts`
- `https://github.com/LiuYangArt/sutu-blender-bridge`

