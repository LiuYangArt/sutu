# 2026-03-05 AI Generator Empty Layer And Timeout

## 背景

- 时间：2026-03-04 ~ 2026-03-05
- 现象：`yunwu` / `gptgod` 在 UI 中提示“生成成功”，但导入图层偶发透明空内容；修复后又出现偶发 `Request timeout`。
- 目标：在不回退到旧 fallback 行为的前提下，完成稳定导入与可定位的调试链路。

## 影响

- 用户侧会看到“成功但空图层”，难以判断是 provider 失败还是本地导入失败。
- 发生 timeout 时缺少直接证据，排查成本高。

## 根因拆解

1. 导入时序竞态（主因）

- `addLayer` 后立即调用 `__loadLayerImages`，但 Canvas renderer 对应 layer 的创建存在异步延后。
- 导致导入阶段可能找不到目标 layer，旧逻辑又存在“静默跳过/吞错”，最终表现为空图层。

2. 错误信号被弱化

- `img.onerror` 曾走 `resolve` 分支，导致 decode 失败时仍可显示“成功”。
- data URL 导入时强制 `crossOrigin='anonymous'` 增加了不必要风险。

3. 超时阈值偏保守

- 生成请求默认超时曾为 `45s`。
- 实际日志中存在 28s 成功与 45s 边界超时并存，说明 provider 存在抖动窗口，45s 容易误杀慢请求。

## 关键证据

- 路径：`C:\Users\LiuYang\AppData\Roaming\com.sutu\debug-data\ai-generator`
- `runId=20260305_001228_579_ubqwno`：`generate.response` 成功，用时约 `27.9s`
- `runId=20260305_001311_287_e8yzyw`：`generate.error`，`E_TIMEOUT`，用时约 `45.0s`
- 同期样本中 `image-fetch` 返回 `200 + image/png + 非零字节`，并且离线校验图片非透明，排除“provider 返回透明图”。

## 修复动作

1. 内置 debug 落盘（替代手工抓包）

- 在 AI 设置增加 debug 开关与“Open Debug Folder”。
- 每次 run 自动落盘：
  - `generate.request`
  - `generate.response`
  - `image-fetch.request`
  - `image-fetch.response`
  - `generate.error` / `image-fetch.error`
- headers 脱敏，避免泄露 key。

2. 导入链路稳态化

- 移除 data URL 的强制 `crossOrigin`。
- `img.onerror` 改为抛错，不再静默成功。
- 导入前等待 renderer 就绪：
  - `addLayer` 后等待 2 帧；
  - `__loadLayerImages` 内针对目标层最多等待 12 帧；
  - 仍不存在则显式抛错（`Layer renderer missing target layers`）。

3. timeout 策略调整

- `generate` 默认超时从 `45_000ms` 提升至 `240_000ms`（4 分钟）。
- debug request 日志记录 `timeoutMs`，便于后续按 run 直接判断是否阈值触发。

## 结果

- “成功但空图层”主路径已修复，可导入。
- timeout 误杀概率显著下降，并且每次失败均可从本地 debug 文件快速定性。

## 经验沉淀

1. 必须优先建设“可观测性”

- 对 AI provider 链路，先保证请求/响应/下载三段全量可追溯，再谈优化。

2. 渲染链路错误不能静默

- 导入、decode、layer-missing 必须 fail-fast，避免“假成功”。

3. 超时应以真实分布定标

- 先用真实 run 样本观察耗时分布，再设阈值；网络/模型抖动场景下要保留足够裕量。

## 后续 guardrail

- 保持 debug 落盘为长期开关能力（默认关闭，可一键开启）。
- 新 provider 接入时，必须覆盖以下场景测试：
  - 远程 URL 下载成功并可 decode；
  - 慢请求超过 45s 但低于 4 分钟；
  - renderer 未就绪时的导入错误可见性。
