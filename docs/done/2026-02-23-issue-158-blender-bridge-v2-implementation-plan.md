# Issue #158 Blender Bridge V2 落地实施计划（Rust Native Protocol + Auto/Manual）

**日期**: 2026-02-23  
**状态**: Draft v2（Review 优化版，可直接进入实现）  
**关联 Issue**: `#158`  
**关联仓库**:
1. Sutu 主仓库：`f:/CodeProjects/PaintBoard`
2. 参考插件：`F:/CodeProjects/BlenderLayer`
3. Sutu Blender 插件仓库：`F:/CodeProjects/sutu_blender_bridge`

## Implementation Plan

## 1. 直接结论

采用“**V2 原生协议 + 选择性复用旧插件模块**”路线，并冻结以下实施口径：

1. 不以兼容 `BLENDER_LAYER_V1 + pickle` 作为交付门槛。
2. 控制面使用 `TCP + MessagePack + u32be 长度前缀`。
3. 数据面优先 `Shared Memory Ring Buffer`，失败自动回退 `LZ4 + TCP`。
4. 产品范围只交付 `auto/manual + port + enable`，不做 live/animation link。
5. MVP 不新增 Bridge 快捷键；若后续新增，必须走 unified command 体系。

该路线与 Issue #158 完全对齐，同时兼顾 Rust 类型安全、可测试性和后续演进上限。

## 2. 范围冻结（MVP）

### 2.1 In Scope

1. Toolbar 右上角新增 Bridge 按钮（位于 Quick Export 旁，图标 `chevrons-left-right-ellipsis`）。
2. Bridge 面板字段仅包含：
   - `Link Mode`：`auto | manual`
   - `Port`
   - `Enable Connection`
3. 设置持久化到 `settings.json`，重启后恢复配置与连接策略。
4. Rust Bridge Runtime（握手、状态机、背压、断连重连、自动降级）。
5. Blender Companion V2（连接、握手、推流、最小 UI）。

### 2.2 Out of Scope

1. Sutu 内 Blender 导航/姿态/镜头控制。
2. live link 模式。
3. animation link（`renderAnimation/requestAnimation/updateAnimation`）。
4. 与本需求无关的 Dock UI 或第三方插件兼容分支默认启用。

## 3. 现状调研摘要

### 3.1 Sutu 主仓现状（可落点）

1. Quick Export 入口可复用为 Bridge 按钮邻位：`src/components/Toolbar/index.tsx`
2. Quick Export 面板骨架可复用：`src/components/QuickExportPanel/QuickExportPanel.tsx`、`src/components/QuickExportPanel/QuickExportPanel.css`
3. App 层已有全局弹窗开关能力：`src/App.tsx`
4. 设置持久化机制完备，可扩展 `bridge` 分组：`src/stores/settings.ts`
5. Rust 端可新增独立 `bridge` 模块并在 `lib.rs` 注册：`src-tauri/src/lib.rs`
6. 已具备 LZ4 依赖能力，可直接用于回退链路：`src-tauri/Cargo.toml`

### 3.2 BlenderLayer 可复用价值评估

**可直接借鉴（高价值）**

1. 长度前缀 framing（`u32be + payload`）：`blenderLayerClient.py`、`blenderLayerServer.py`
2. 连接生命周期（connect/disconnect、发送队列泵、后台线程）
3. SharedMemory 生命周期（attach/close/unlink）
4. 自动拉起 Blender 的参数组织方式（含 host/port 注入）

**只做参考（中价值）**

1. Blender draw handler/timer/depsgraph hook 的挂载顺序
2. 断线回收顺序（handler/timer/socket/shm）

**不建议复用（低价值）**

1. `pickle` 序列化与 `BLENDER_LAYER_V1`
2. `renderAnimation/requestAnimation/updateAnimation` 等超范围消息
3. Krita Dock UI 与其状态管理

### 3.3 `sutu_blender_bridge` 当前状态

1. 当前仅模板框架：`__init__.py` + `auto_load.py` + `blender_manifest.toml`
2. 尚未实现协议、连接状态机和推流链路
3. 适合作为 Companion V2 的干净落地基座

## 4. 方案对比（含推荐）

### 方案 A（不推荐）：继续兼容旧协议

效果/用途：最快跑通一版，但沿用 `pickle + 旧消息`。  
优点：短期实现快。  
缺点：Rust 端协议黑盒、类型不安全、测试成本高、长期维护负担重。

### 方案 B（可选过渡）：双栈桥接（V1 适配层 + V2）

效果/用途：先兼容旧插件，再迁移到 V2。  
优点：迁移平滑。  
缺点：双倍维护，复杂度高；与本 issue 的 MVP 目标冲突。

### 方案 C（推荐）：V2 原生协议 + 选择性复用模块

效果/用途：直接交付 Rust 原生可演进链路。  
优点：类型安全、性能上限高、测试友好、与 issue 完全一致。  
缺点：首版需要一次协议冻结与跨仓联调。

**推荐结论**：选择方案 C。

## 5. V2 协议冻结（MVP）

### 5.1 传输与安全边界

1. 控制面：`TCP localhost:<port>`，默认 `127.0.0.1:30121`
2. 编码：`MessagePack`
3. Framing：`u32be payload_len + payload`
4. 握手魔数：`SUTU_BRIDGE_V2`
5. 端口校验：`1024-65535`
6. 控制消息最大长度：`1 MiB`（超限直接断开并上报错误码）
7. 仅监听 loopback，禁止 `0.0.0.0` 暴露

### 5.2 握手与能力协商（冻结字段）

`Hello`（Companion -> Sutu）：

1. `magic`（固定 `SUTU_BRIDGE_V2`）
2. `protocol_version`（MVP 固定 `2`）
3. `capabilities`（数组）：`shm_ring`、`tcp_lz4`、`chunked_frame`
4. `client_name`、`client_version`

`HelloAck`（Sutu -> Companion）：

1. `accepted`（bool）
2. `server_version`
3. `selected_transport`（`shm | tcp_lz4`）
4. `reason`（拒绝时填充）

### 5.3 最小消息集与关键约束

1. `Hello` / `HelloAck`
2. `StartStream` / `StopStream`
3. `FrameMeta`
4. `Ack`
5. `Error`
6. `Heartbeat`

`FrameMeta` 核心字段：

1. `frame_id`（u64，单会话递增）
2. `width` / `height` / `stride`
3. `pixel_format`（MVP 固定 `rgba8`）
4. `transport`（`shm` 或 `tcp_lz4`）
5. `shm_slot`（shm）或 `chunk_size`（tcp_lz4）
6. `timestamp_ms`

运行时默认参数（MVP）：

1. `heartbeat_interval_ms = 1000`
2. `heartbeat_timeout_ms = 5000`
3. `max_inflight_frames = 3`（超限后按最新帧优先丢弃旧未确认帧）
4. `reconnect_backoff_ms = [500, 1000, 2000, 5000...]`（上限 5s）

### 5.4 状态机（实现口径）

`Disabled -> Listening -> Handshaking -> Streaming -> Recovering -> Listening/Disabled`

1. `Enable=false`：强制进入 `Disabled`，释放 listener/socket/shm
2. `Enable=true + manual`：进入 `Listening`，等待 Companion 连接
3. `Enable=true + auto`：`Listening` 后触发 launcher，失败不阻塞 manual 回退
4. 协商 `shm` 失败：保持会话，自动切换 `tcp_lz4`
5. `heartbeat_timeout` 或 socket error：进入 `Recovering`，按退避重连

## 6. 模块化落地设计

### 6.1 PaintBoard（Sutu 主仓）

**前端**

1. 新增 Bridge 面板组件（视觉对齐 Quick Export）：`src/components/BridgePanel/*`
2. Toolbar 增加 Bridge 按钮：`src/components/Toolbar/index.tsx`
3. App 增加 `showBridgePanel` 与全局打开入口：`src/App.tsx`
4. Settings 新增 `bridge` 分组并持久化：`src/stores/settings.ts`
5. i18n 增量 key（`en-US`、`zh-CN` 同步）：`src/locales/en-US.json`、`src/locales/zh-CN.json`

建议新增 i18n key：

1. `bridge.title`
2. `bridge.linkMode`
3. `bridge.mode.auto`
4. `bridge.mode.manual`
5. `bridge.port`
6. `bridge.enableConnection`
7. `bridge.status.*`（idle/listening/connected/degraded/error）

**后端（Rust）**

1. 新建：`src-tauri/src/bridge/*`
2. 建议结构：
   - `mod.rs`
   - `protocol.rs`（消息结构 + 编解码）
   - `framing.rs`（长度前缀）
   - `runtime.rs`（状态机）
   - `transport_shm.rs`
   - `transport_tcp_lz4.rs`
   - `launcher.rs`
   - `errors.rs`
3. IPC 命令建议（放 `bridge/commands.rs`，再由 `lib.rs` 注册）：
   - `bridge_get_status`
   - `bridge_set_config`
   - `bridge_enable_connection`
   - `bridge_disable_connection`
   - `bridge_manual_connect`
4. 避免继续膨胀 `src-tauri/src/commands.rs`，Bridge 命令单独模块化。

### 6.2 `sutu_blender_bridge`（Companion 插件仓）

1. 复用旧插件的 framing/队列泵/生命周期骨架，替换协议层
2. 建议目录：
   - `bridge/framing.py`
   - `bridge/messages.py`
   - `bridge/client.py`
   - `bridge/shm_ring.py`
   - `bridge/frame_sender.py`
   - `operators/connect.py`
   - `operators/stream.py`
   - `ui/panel.py`
3. 连接策略：
   - `manual`：用户点击 Connect
   - `auto`：读取启动参数或环境变量自动连接
4. 显式删除超范围能力：live/animation/nav

## 7. 分阶段实施（P0-P5）

### P0 协议冻结（0.5-1 天）

产出：

1. `Bridge V2 Protocol Spec`（`docs/design/`）
2. 消息 schema + 错误码 + 状态机图

退出条件：

1. 字段冻结并通过评审
2. 给出默认参数（heartbeat/backpressure/reconnect）

### P1 Rust Bridge Runtime（2-3 天）

产出：

1. TCP 控制面、会话状态机、heartbeat、Ack 背压
2. settings 读写与 enable 开关
3. manual 监听链路

退出条件：

1. 可在无 Blender UI 参与下通过协议单测
2. 断连可自动恢复到 Listening

### P2 Blender Companion V2（2-3 天）

产出：

1. Companion 连接与推流主循环
2. `Hello/HelloAck/StartStream/StopStream` 闭环
3. 最小 UI（connect/port/mode）

退出条件：

1. manual 模式可稳定连通并持续收帧
2. 协议版本不匹配时错误可诊断

### P3 数据面（2-3 天）

产出：

1. Shared Memory Ring Buffer
2. `tcp_lz4` 回退链路
3. 断连重连与资源回收

退出条件：

1. shm 可用时优先 shm
2. shm 失败自动降级且不中断会话

### P4 Sutu UI 接入（1-2 天）

产出：

1. Toolbar Bridge 按钮 + Bridge 面板
2. `enable/mode/port` 三项配置
3. auto 拉起 Blender（路径校验 + 错误提示）

退出条件：

1. 重启后配置恢复
2. auto 失败不阻塞用户切回 manual

### P5 测试与验收（2 天）

产出：

1. 自动化测试补齐（Rust + 前端 + feature）
2. Windows/macOS 手工联调记录
3. 回归清单与结论

退出条件：

1. 满足第 9 节全部门禁
2. Issue #158 验收项全部可打勾

## 8. Task List（可直接开工）

### 8.1 PaintBoard 主仓任务

- [x] 在 `src/stores/settings.ts` 新增 `bridge` 配置模型与持久化迁移逻辑
- [x] 新增 `src/components/BridgePanel/BridgePanel.tsx` + CSS，复用 Quick Export 视觉骨架
- [x] 在 `src/components/Toolbar/index.tsx` 增加 Bridge 按钮和打开入口
- [x] 在 `src/App.tsx` 增加 `showBridgePanel` 与全局桥接函数（window bridge）
- [x] 在 `src/locales/en-US.json`、`src/locales/zh-CN.json` 补齐 Bridge 文案
- [x] 新增 `src-tauri/src/bridge/*` 模块与协议实现
- [x] 在 `src-tauri/src/lib.rs` 注册 Bridge IPC（避免继续向 `commands.rs` 扩张）
- [x] 为 Bridge 模块新增 Rust 单测（codec/framing/state machine）
- [x] 补齐 `tests/features/blender-bridge-v2-rust-native-protocol-auto-manual.feature.ts`

### 8.2 Companion 插件仓任务（`sutu_blender_bridge`）

- [ ] 新建 `bridge/messages.py`，实现 V2 消息定义与编解码
- [ ] 新建 `bridge/framing.py`，实现长度前缀收发
- [ ] 新建 `bridge/client.py`，实现连接状态机与重连
- [ ] 新建 `bridge/shm_ring.py`，实现共享内存读写与清理
- [ ] 新建 `bridge/frame_sender.py`，实现 `FrameMeta + payload` 发送
- [ ] 新增 `operators/connect.py`、`operators/stream.py` 与最小 UI
- [ ] 删除/禁用 animation/live 相关命令和面板入口

## 9. 测试与验收门禁

### 9.1 自动化测试（必须）

1. Feature 测试：`tests/features/blender-bridge-v2-rust-native-protocol-auto-manual.feature.ts`
2. Rust 单测：
   - MessagePack roundtrip
   - Framing 边界（粘包/半包/超长包）
   - 状态机（enable/manual/auto/断连重连）
   - 背压（inflight 上限 + 丢帧策略）
3. 前端测试：
   - Bridge 面板字段渲染
   - settings 持久化回读
   - enable/mode/port 触发对应 IPC

建议执行命令：

1. `pnpm -s typecheck`
2. `pnpm -s test -- tests/features/blender-bridge-v2-rust-native-protocol-auto-manual.feature.ts`
3. `cargo check --manifest-path src-tauri/Cargo.toml --lib`
4. `cargo test --manifest-path src-tauri/Cargo.toml bridge`

### 9.2 手工联调矩阵（必须）

| 平台 | 模式 | 预期传输 | 预期结果 |
|---|---|---|---|
| Windows | manual | shm 优先 | 可连接、持续收帧、关闭后资源释放 |
| Windows | auto | shm 优先 | 可拉起 Blender 并自动连接 |
| macOS | manual | shm 优先 | 可连接、持续收帧、关闭后资源释放 |
| macOS | auto | shm 优先 | 可拉起 Blender 并自动连接 |
| Windows/macOS | manual/auto | tcp_lz4 回退 | 强制关闭 shm 后仍可收帧 |

### 9.3 手工步骤（示例口径）

1. 打开 Sutu，确认 Toolbar 出现 Bridge 按钮（位于 Quick Export 旁）。
2. 打开 Bridge 面板，设置 `mode=manual`、`enable=true`、`port=30121`。
3. 在 Blender Companion 点击 Connect，预期 Sutu 状态从 `listening -> connected`。
4. 强制禁用 shm（调试开关或权限模拟失败），预期自动回退 `tcp_lz4`，画面不断流。
5. 切换 `mode=auto` 并配置 Blender 路径，重启 Sutu，预期自动拉起并连接成功。
6. 将 `enable=false`，预期 listener 关闭，Blender 侧连接失败且错误提示清晰。
7. 全流程确认没有 live/animation 相关 UI 或消息流。

### 9.4 发布前 DoD（全部必须满足）

- [ ] Issue #158 的 8 条验收标准全部通过
- [ ] Windows + macOS 联调矩阵全部通过
- [ ] 自动化测试命令全绿
- [ ] Bridge 配置重启后可恢复
- [ ] shm->tcp_lz4 自动降级行为稳定
- [ ] 无 live/animation 代码路径残留

## 10. 可观测性与排障要求

1. Rust runtime 日志至少包含：`session_id`、`frame_id`、`state`、`transport`、`drop_reason`
2. 关键错误统一错误码（如 `E_PORT_IN_USE`、`E_PROTO_MISMATCH`、`E_SHM_ATTACH_FAIL`）
3. Blender Companion 日志包含：连接生命周期、握手结果、当前传输模式
4. 出现连接失败时，UI 必须展示“可行动”的提示（例如端口占用、路径未配置、协议版本不匹配）

## 11. 主要风险与应对

1. **风险**：Blender Python 端 `msgpack` 分发不稳定  
   **应对**：优先可捆绑 wheel；不行则内置最小依赖包并提供版本探测。

2. **风险**：共享内存在不同平台命名/权限差异导致失败  
   **应对**：握手协商能力位，失败自动降级 `tcp_lz4`，功能不中断。

3. **风险**：auto 拉起参数在用户环境差异大  
   **应对**：路径校验 + 明确错误提示 + 一键切 manual。

4. **风险**：背压策略不当导致内存堆积或高延迟  
   **应对**：固定 inflight/ring slot 上限 + Ack 超时丢帧 + 指标日志。

## 12. 依赖与待确认项（不阻塞开工）

1. `sutu_blender_bridge` 的最终分发方式（是否需要 Blender Extension 平台兼容包）
2. `msgpack` 依赖打包策略（wheel/内置/运行时检查）
3. auto 模式在 macOS 的 Blender 启动参数差异是否需要单独适配

## 13. 置信度与结论

**置信度**：0.88（高）  

当前方案已具备“可开发、可联调、可验收”三要素：范围清晰、协议冻结字段清晰、阶段退出条件和测试门禁清晰，可直接按 Task List 启动实施。

## 14. 补充策略文档

SHM 与 Cycles 已拆分为两份独立策略文档：

1. `docs/design/2026-02-23-bridge-shm-and-transport-strategy.md`
2. `docs/design/2026-02-23-bridge-cycles-capture-strategy.md`

后续 Bridge 实现、评审与回归测试按对应策略文档分别执行。
