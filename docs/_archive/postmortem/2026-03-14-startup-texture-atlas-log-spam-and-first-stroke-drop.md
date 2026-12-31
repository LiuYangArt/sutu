# 启动期纹理笔刷加载刷屏报错与首笔丢失复盘

## 日期
2026-03-14

## 问题描述

用户反馈：当初始笔刷为纹理笔刷时，刚进入应用会出现两类异常：

1. 控制台在启动阶段连续打印多条 `[TextureAtlas] Failed to load texture: <id>`。
2. 冷启动后前几笔存在丢笔，随后恢复正常。

该问题在“启动即绘制”场景最明显，稳定复现，且同一个 texture id 会重复报错。

## 直接结论

本次问题是“启动时序 + 纹理来源策略”叠加造成：

1. 当前纹理笔尖大量是 `id + 尺寸` 轻引用（`data` 为空），需要通过 `project` 协议按 id 拉取。
2. 启动早期 transport 未就绪时，这条 protocol 路径暂时不可用。
3. `TextureAtlas` 对该阶段失败按 error 输出，且同一 id 可被多次重试，导致控制台刷屏。
4. 同期 `setTextureSync` 在纹理未就绪时会跳过 dab，导致启动前几笔可见丢失。

## 根因分析

### 1. 协议可达性与运行时状态没有分层

旧逻辑把“transport 暂未就绪（可恢复）”和“纹理真实不可加载（需告警）”都当成同一类错误处理。

结果是：

- 在启动窗口内出现大量非致命 error；
- 错误噪音掩盖了真正需要关注的失败。

### 2. 纹理轻引用策略放大了启动窗口

笔刷预设在 runtime 中通常只保留 `tipId + width/height`，`data` 为空，意味着：

- 一旦 protocol 取图暂不可用，就没有立即可用的数据源；
- `setTextureSync` 会连续返回 `false`，首批 dab 被跳过。

### 3. 错误输出缺少去重

同一 texture id 在短时间内被多次尝试时，旧实现每次都打印 error，形成刷屏。

## 修复方案

### 1. 增加 protocol transport 门禁

- 在 `projectProtocolUrl` 增加 `hasProjectProtocolTransport()`。
- `brushLoader` 在 transport 不可用时直接返回 `null`，不再发起无效 fetch。

### 2. 启动恢复后预解码当前纹理笔刷

- 在 `restoreStartupBrushPresetSelection()` 后补一次启动预解码。
- 若当前 `brushTexture` 有内联 `data` 且未解码，提前写入 `imageData`，缩短首笔等待窗口。

### 3. `TextureAtlas` 错误分级与去重

- transport 未就绪且无内联 data：视为启动瞬态，不打 error。
- 真实失败：同一 texture id 只打印一次（去重集合）。
- 纹理后续成功上传后，清除该 id 的失败标记。

### 4. 同步路径补 base64 兜底

- `setTextureSync` 新增 `decodeBase64ToImageDataSync` 分支。
- 在有内联数据时可直接走同步上传，进一步降低首笔丢失概率。

## 验证结果

已通过：

```bash
pnpm -s vitest run src/utils/brushLoader.test.ts src/utils/projectProtocolUrl.test.ts
pnpm -s typecheck
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

验证结论：

1. 启动阶段不再出现同一纹理 id 的 error 刷屏。
2. transport 未就绪场景不再触发无意义 protocol 请求。
3. 首笔可见性显著改善，纹理可在可用后正常加载并继续绘制。
4. 变更满足仓库 file-size guardrail 与标准验证流程。

## 经验教训

1. 对异步能力（transport / device limits / runtime bridge）必须区分“初始化中”与“最终失败”。
2. 启动链路的日志策略应做分级：瞬态状态用静默或 debug，确定性失败再告警。
3. 纹理等资源若采用轻引用，必须配套“同步兜底 + 启动预热 + 去重重试”组合策略。
4. 控制台刷屏本身就是可靠性问题，会显著增加排障成本，应纳入回归标准。

## 后续 guardrail

1. 资源加载错误日志默认按资源 key 去重（至少按 session 级别）。
2. 新增依赖 runtime transport 的加载路径时，必须提供 `is-ready` 判定或等价门禁。
3. 启动阶段关键资源建议提供预热入口，并明确“失败是否可恢复”的语义。
4. 回归测试要覆盖“冷启动 + 立即交互”的首帧窗口，而不只覆盖稳定态。
