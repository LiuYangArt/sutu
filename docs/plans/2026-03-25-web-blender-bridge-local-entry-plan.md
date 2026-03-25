# Web Blender Bridge 方案一：本地 HTTP 入口模式实施方案

- 日期：2026-03-25
- 状态：Draft
- 对应 Issue：https://github.com/LiuYangArt/sutu/issues/228
- 适用仓库：
1. `sutu`（本仓）
2. `sutu-blender-bridge`（插件仓）

## 1. 背景与问题定义

2026-03-12 的复盘已经确认：线上 `HTTPS` 页面不能直接连接本地明文 `ws://127.0.0.1`，这属于浏览器安全模型约束，不是业务实现偶发 bug。

现状结果是：

1. Web 版 Blender Bridge 被临时停用；
2. 桌面版可用，但纯 Web 工作流断裂；
3. 用户仍会自然把“线上页面无法连本地端口”理解为“功能不稳定”。

本方案目标不是绕过浏览器安全策略，而是选择与浏览器策略一致的运行模式恢复能力。

## 2. 直接结论

采用“方案一：本地 HTTP 入口模式（Local Entry）”。

核心原则：

1. 线上站点（`https://sutupaint.com`）继续不直连本地 Bridge；
2. 需要 Blender Bridge 的 Web 用户，进入本机 `http://127.0.0.1:<ui_port>` 本地入口；
3. 在同一安全级别下连接本机 Bridge WebSocket（`ws://127.0.0.1:<bridge_port>`）；
4. 保留后续演进到方案二（`wss + 证书链`）的接口，但本期不做。

## 3. 目标与非目标

### 3.1 目标

1. 恢复 Web 端 Blender Bridge 可用路径，且不破坏桌面 Native Bridge。
2. 把能力明确分层为“线上只读提示”和“本地入口可连接”，避免 UI 误导。
3. 引入最小可用安全措施（loopback 绑定 + token + 单会话约束）。
4. 提供低学习成本启动方式（插件按钮或一键脚本）。

### 3.2 非目标

1. 本期不在线上 HTTPS 站点启用本地明文端口连接。
2. 本期不实现跨机器远程连接。
3. 本期不建设完整证书签发/信任链系统。
4. 本期不重构桌面 Rust Bridge 传输架构。

## 4. 现有约束与输入事实

1. `sutu` 已在 Web runtime 下关闭 Blender Bridge 可连接入口，仅保留“不支持”提示。
2. `sutu-blender-bridge` 保留 WebSocket/Auto 代码，但 UI 层做了禁用拦截。
3. 既有 Web Bridge 协议与运行时（`hello`/`hello_ack`/`frame`）已经存在可复用实现。
4. 历史排障数据表明主要性能瓶颈在采集与前端合成，而非“本地 loopback 网络不可行”。

## 5. 总体方案

### 5.1 运行模式分层

定义两种用户可见模式：

1. `Hosted Mode`（线上托管模式）
2. `Local Entry Mode`（本地入口模式）

模式行为：

1. Hosted Mode：显示 Bridge 不支持提示 + “打开本地入口”引导。
2. Local Entry Mode：允许启用 WebSocket Bridge，并显示连接状态与错误信息。

### 5.2 本地入口形态

本地入口可由插件仓提供轻量 HTTP 服务与页面入口，建议默认：

1. 监听：`127.0.0.1:<ui_port>`（仅 loopback）
2. 页面：`/app`（或已有 Web 入口路由）
3. 参数：携带本次会话 bridge 地址与 token（仅短时有效）

示例 URL（仅示意）：

`http://127.0.0.1:30124/app?bridgeMode=local&hostname=http://127.0.0.1&port=30122&token=<session_token>`

### 5.3 与 YACD 可借鉴点

可借鉴：

1. URL 参数承载 host/port/secret 的接入习惯；
2. 参数读取后清理地址栏，减少泄漏与复制传播；
3. 本地入口化部署而非强行要求线上 HTTPS 直连本地端口。

不借鉴：

1. 不把“HTTP 可连通”误包装为“线上 HTTPS 通用可用”；
2. 不省略明确的模式提示与引导。

## 6. 架构设计

### 6.1 组件与职责

`sutu`（Web 前端）职责：

1. 识别当前运行模式（Hosted 或 Local Entry）。
2. 根据模式启用/禁用 Bridge 设置项。
3. 在 Local Entry 模式下启动 `WebSocketBridgeRuntime`。
4. 保留既有 frame 应用链路（`__loadLayerImages`）。

`sutu-blender-bridge`（插件）职责：

1. 负责启动本地入口 HTTP 服务（可复用 Python 原生能力）。
2. 负责生成短时 token 并校验 WebSocket 握手 token。
3. 暴露“启动本地入口并打开浏览器”入口。
4. 保持 Native 桌面路径为默认主路径。

### 6.2 模式判定规则（建议）

满足全部条件判定为 Local Entry Mode：

1. `location.protocol === 'http:'`
2. `location.hostname` 是 `127.0.0.1` 或 `localhost`
3. `bridgeMode=local`（显式声明）

其他情况默认 Hosted Mode。

### 6.3 WebSocket 握手与鉴权（建议）

握手增加 token 语义（向后兼容）：

1. 客户端 `hello` 携带 `token`
2. 插件校验 token、过期时间、会话状态
3. 校验失败返回 `hello_ack.accepted=false` + 明确 reason

token 约束建议：

1. 随机高熵字符串（至少 128-bit）
2. TTL 默认 10 分钟
3. 一次会话可复用，退出或超时失效
4. 永远不绑定 `0.0.0.0`，仅 `127.0.0.1`

### 6.4 UI/UX 行为

Hosted Mode：

1. 显示“线上模式不支持本地 Bridge”
2. 显示“打开本地入口”按钮与步骤说明
3. 不显示可操作开关，避免误点击

Local Entry Mode：

1. 显示 `Enable Connection` + 状态 pill
2. 可查看当前 bridge 端口与 transport（websocket）
3. 连接失败给出可执行提示（端口未监听、token 过期、被拒绝）

## 7. 实施计划（Implementation Plan）

### Phase 0：需求冻结与接口冻结

1. 冻结 Hosted/Local 两种模式行为定义。
2. 冻结 token 字段与错误码最小集合。
3. 冻结 UI 文案与 i18n key 命名。

### Phase 1：插件侧本地入口能力

1. 新增本地 HTTP 入口服务（loopback only）。
2. 新增会话 token 生成、缓存、过期、校验。
3. 新增“打开本地入口”操作入口（按钮或命令）。
4. 保留 Native 默认，不影响现有桌面链路。

### Phase 2：前端模式化接入

1. 新增运行模式判定与分流。
2. Hosted Mode 继续禁用连接，但提供引导按钮。
3. Local Entry Mode 恢复 WebSocket bridge 可连接路径。
4. 与现有 `useBridgeFrameRuntime` 保持最小侵入集成。

### Phase 3：观测与回归

1. 增加关键日志：模式判定、token 校验失败原因、连接状态迁移。
2. 增加 feature tests：Hosted 禁用、Local 可连、token 失败可诊断。
3. 输出验收报告与回退开关说明。

## 8. 任务拆解（Task List）

### 8.1 `sutu` 仓任务

1. 运行模式判定模块与桥接入口分流。
2. BridgeSettings 视图状态机更新（Hosted/Local 双态）。
3. i18n 补齐中英文本地入口文案。
4. 测试补齐：
   - Hosted 模式下不出现可连接入口
   - Local 模式下可启用连接并消费 frame
   - token 错误时有明确提示

### 8.2 `sutu-blender-bridge` 仓任务

1. 本地 HTTP 入口服务启动/停止生命周期管理。
2. WebSocket 握手 token 校验链路。
3. 插件 UI 新增“打开本地入口”操作与引导文本。
4. 兼容原 Native 流程与 Auto 逻辑的回归检查。

### 8.3 文档与发布任务

1. 用户文档新增“本地入口模式”使用步骤。
2. FAQ 增加“为什么线上网页不可直连本地端口”解释。
3. 版本发布说明标注能力边界与已知限制。

## 9. 验收标准

功能验收（必须全部满足）：

1. 线上 `https://sutupaint.com` 中，Bridge 不可直接开启且有清晰引导。
2. 本地入口 `http://127.0.0.1:<ui_port>/app` 中，Bridge 可连接并稳定接收帧。
3. 未携带 token、token 错误、token 过期时，均能明确失败原因。
4. 桌面 Native Bridge 回归通过，不出现行为退化。

质量验收（建议门槛）：

1. 连续推流 10 分钟无崩溃、无连接风暴。
2. 首帧可见时延与当前 WebSocket MVP 同量级或更优。
3. 模式切换路径不会出现“UI 可开但链路不可用”的假阳性状态。

## 10. 测试计划

### 10.1 自动化测试

`sutu`：

1. Hosted 模式 Bridge UI 行为测试。
2. Local Entry 模式握手与帧消费测试。
3. token 失败分支测试。

`sutu-blender-bridge`：

1. Python `compileall`。
2. token 生成与过期逻辑单测（若已有测试框架）。
3. 本地入口服务生命周期测试（启动/端口占用/停止）。

### 10.2 手工测试步骤（Windows）

1. 启动 Blender 插件，点击“启动本地入口”。
2. 浏览器打开本地 URL，确认显示 Local Entry 模式标识。
3. 在设置中启用 Bridge，期望状态从 Listening 到 Connected。
4. 在 Blender 执行单帧发送，期望 Sutu `BlenderBridge` 图层更新。
5. 启动流式发送 5 分钟，观察无明显卡死与断连风暴。
6. 关闭插件服务后重连，期望状态可恢复并有明确错误提示。

## 11. 风险与缓解

### 11.1 风险：本地入口端口冲突

缓解：

1. 端口冲突自动尝试候选端口区间。
2. UI 清晰展示当前入口 URL。

### 11.2 风险：token 泄漏（截图/日志/历史记录）

缓解：

1. 读取后立即清理地址栏参数。
2. token 短 TTL + 会话失效策略。
3. 日志中避免原文打印 token。

### 11.3 风险：用户混淆 Hosted 与 Local 行为

缓解：

1. 模式标识视觉上明确区分。
2. Hosted 模式禁用交互而非仅提示文本。
3. FAQ 与引导步骤统一话术。

## 12. 回退策略

如上线后出现严重稳定性问题：

1. 前端保留 feature flag，一键回退为“Web 不支持”模式；
2. 插件保留本地入口能力但默认隐藏；
3. 收集失败日志并回到 Phase 0 重新冻结接口。

## 13. 里程碑与时间盒（建议）

1. M1（2-3 天）：接口冻结 + 插件本地入口 PoC。
2. M2（2-4 天）：前端模式分流 + Local 可连通。
3. M3（2-3 天）：测试补齐 + 文档发布 + 小范围验证。

总计建议：6-10 个工作日（不含跨仓发布排期）。

## 14. 开放问题

1. 本地入口静态资源由插件仓内置，还是由主仓发布包按版本分发？
2. token 与会话状态是仅内存态，还是需要轻量持久化以支持插件重启恢复？
3. 后续若加入远程协作，是否沿用 Local Entry 协议还是另开 transport contract？

## 15. 与既有文档关系

1. 本文是“恢复 Web Bridge 可用路径”的执行方案。
2. 历史结论以 `2026-03-12` 复盘为事实基线，不推翻此前停用决策。
3. 若本文进入 Implemented 状态，需要同步更新：
   - `docs/knowledge/features/blender-bridge.md`
   - `docs/postmortem`（若实施中出现新故障）
   - 对应仓库发布说明
