# Web Blender Bridge 在线站点 HTTPS 与本地明文 WebSocket 不兼容复盘

## 日期
2026-03-12

## 问题描述

用户反馈 `https://sutupaint.com/` 的网页正式站点无法连接 Blender Bridge，而本地开发页 `http://localhost:1420/app` 可以正常连接同一台机器上的 Blender 插件。

现场现象包括：

1. 设置页中的 Blender Bridge 显示连接失败。
2. 浏览器控制台持续出现 `WebSocket connection to 'ws://127.0.0.1:30122/' failed`。
3. Blender 插件侧显示 `Listening`，说明插件本地服务本身已经启动。

这类“线上站点失败、本地 dev 成功”的差异，说明问题不在插件是否启动，而更可能来自浏览器安全上下文、页面协议和本地桥接协议之间的不兼容。

## 直接结论

根因不是 Cloudflare，也不是 Blender 插件没监听，而是：

1. 线上网页运行在 `HTTPS` 安全上下文；
2. Blender 插件当前只暴露本地明文 `ws://127.0.0.1:30122`；
3. 浏览器会拦截 `HTTPS page -> ws://localhost` 这类不安全 WebSocket 连接。

因此：

- `http://localhost:1420/app -> ws://127.0.0.1:30122` 可以工作；
- `https://sutupaint.com -> ws://127.0.0.1:30122` 会失败；
- 失败是协议安全级别不匹配，不是站点业务逻辑“偶发不稳定”。

## 证据链

### 1. Web 前端默认就是连接本地 `ws://127.0.0.1:30122`

前端 `websocketBridgeRuntime` 的默认地址是：

- `ws://127.0.0.1:30122`

这说明 Web 版设计从一开始就是让网页直接连本地 Blender 插件暴露的明文 WebSocket。

### 2. Blender 插件实现的是本地明文 WebSocket server，而不是 `wss://`

插件侧 `bridge/websocket_server.py` 使用普通 `socket` 手工处理握手，监听 `127.0.0.1:<port>`，没有 TLS、证书或本地可信链路。

这意味着插件并不具备在线上 `HTTPS` 页面下安全接入的前提能力。

### 3. 正式站点响应头里没有额外 CSP `connect-src` 限制

排查 `sutupaint.com` 实际响应头后，没有看到把 `ws://127.0.0.1` 单独拦掉的站点级 `Content-Security-Policy`。

所以本次失败不应归因于“Cloudflare 配置错误”或“站点响应头误配”，而应归因于浏览器对不安全 WebSocket 的默认限制。

## 根因分析

### 1. 设计上把“本地开发页可用”误当成了“正式 HTTPS 站点也可用”

本地开发页本身是 `http://`，可以直接连本地 `ws://`。但正式线上站点是 `https://`，安全上下文不同。

如果没有显式把这两种页面协议区分开，就会错误地认为“既然 dev 能连，prod 也应该能连”。

### 2. Web Blender Bridge 的运行前提其实是一个未表达出来的隐藏约束

旧 UI 暴露了：

- `WebSocket URL`
- `Enable Connection`

这会让用户自然认为线上网页也被正式支持。

但真实约束是：

- 只有本地 `http://` 开发页才可能连接当前插件；
- 正式 `https://` 站点并不具备连接前提。

也就是说，问题不只是连接失败，而是产品界面把一个“实际上不支持的能力”伪装成了可配置功能。

### 3. 插件侧 `WebSocket / Auto` 继续可选，会放大误导

Blender 插件仍然提供：

- `WebSocket`
- `Auto`

这让用户更容易继续尝试 Web 路径，并把失败理解为“插件坏了”或“网站故障”。

实际上在现阶段，这两条路径对线上网页都不可用，继续保留可操作入口只会制造更多无效排查。

## 修复方案

### 1. 网页端直接停用 Blender Bridge WebSocket 入口

在 `PaintBoard` 中：

1. Web runtime 下不再初始化 Blender Bridge WebSocket 连接；
2. 设置页不再显示 `WebSocket URL` 和 `Enable Connection`；
3. 直接展示“网页版暂不支持，请使用桌面版”的文案；
4. 保留 Blender 插件仓库入口，方便用户找到桌面配套链路。

### 2. Blender 插件侧临时禁用面向网页端的路径，但保留代码

在 `sutu_blender_bridge` 中：

1. 默认传输模式改为 `Native`；
2. `WebSocket / Auto` 仍保留在代码和配置中，但在 UI/操作层直接拦截；
3. 当用户选择这两种模式时，明确提示“Web Blender Bridge 已临时禁用，请使用桌面版”。

这满足当前策略：

- 不删除实现，方便未来恢复；
- 不继续暴露当前不可用的线上能力。

## 验证结果

本次修复后的验证结果：

### PaintBoard

已通过：

```bash
pnpm typecheck
pnpm test -- tests/features/web-blender-bridge-websocket.feature.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

验证结论：

1. Web 设置页已改为“不支持”提示；
2. Web runtime 不再尝试建立 Blender Bridge WebSocket 连接；
3. 旧的 Web Blender Bridge feature 测试已按新产品预期更新。

### sutu_blender_bridge

已通过：

```bash
python -m compileall F:\CodeProjects\sutu_blender_bridge\ui F:\CodeProjects\sutu_blender_bridge\operators F:\CodeProjects\sutu_blender_bridge\bridge F:\CodeProjects\sutu_blender_bridge\i18n.py
```

验证结论：

1. 插件侧 Python 代码可正常编译；
2. `Native` 桌面路径仍保留；
3. `WebSocket / Auto` 已被显式挡住并提示用户改用桌面版。

## 经验教训

1. 任何“网页直接连接本地服务”的能力，都必须先检查页面协议与本地桥接协议是否处于同一安全等级。
2. 本地 dev 可用，不等于正式线上站点可用；`http://localhost` 与 `https://production` 的浏览器安全规则是两套世界。
3. 如果一个能力当前只在开发环境成立，就不能把它原样暴露到正式产品 UI。
4. 当功能失败的根因是“平台约束”而不是“实现 bug”时，优先做的是：
   - 停止误导性的入口；
   - 明确说明不支持；
   - 给出正确替代路径。

## 后续 guardrail

1. 后续若重新启用 Web Blender Bridge，必须先补齐明确方案：
   - `wss://` 能力；
   - 本地证书/信任链；
   - 或独立 companion / relay 路径。
2. 在没有安全链路前，正式线上站点不应再暴露“可连接 Blender WebSocket”的 UI。
3. 任何依赖浏览器安全上下文的功能，在提测前都必须至少覆盖：
   - `http://localhost`
   - `https://preview/prod`
   两种环境的行为对比。
