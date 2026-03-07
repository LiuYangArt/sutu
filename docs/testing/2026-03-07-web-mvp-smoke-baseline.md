# Web MVP 冒烟基线（Issue #178）

## 1. 目标

把 `docs/plans/2026-03-05-web-cloudflare-pages-mvp-plan.md` 中 MVP 阶段 A/B 的手动验收项，沉淀为一套可复用的 Web 回归基线：

- 自动化优先：Chromium 作为 MVP 主基线，直接跑 Playwright 冒烟。
- 手工复核对齐：Firefox / Safari 使用同一清单复测，避免每次凭记忆回归。
- 问题归类统一：发现问题时按渲染 / 输入 / 持久化 / 导出归档，减少沟通成本。

## 2. 自动化命令

### 2.1 Chromium 冒烟门禁（默认）

```bash
pnpm test:e2e:web-smoke
```

用途：

- 本地开发自测
- CI 必跑 Web MVP 主基线
- 线上预览回归前快速确认

### 2.2 跨浏览器基线复测

```bash
pnpm exec playwright install chromium firefox webkit
pnpm test:e2e:web-smoke:baseline
```

用途：

- 发布前手工/半自动回归
- 记录 Firefox / Safari（通过 WebKit 近似）差异

> 说明：`webkit` 用于提供 Safari 方向的近似基线；若发现差异，仍需在真实 Safari 上手工复核一次。

## 3. 基线场景

当前 `e2e/web-mvp-smoke.spec.ts` 固化了 4 个 MVP 场景：

1. `/app` 首屏可加载，无阻塞性运行时错误。
2. 画笔连续绘制可见，橡皮擦可以把局部结果拉回接近初始状态。
3. 缩放与平移会真正改变 viewport，而不是只有按钮响应。
4. PNG 导出在 Web fallback 路径下可生成下载文件。

这 4 项分别对应计划文档中的：页面加载、连续绘制、橡皮擦、缩放平移、PNG 导出。

## 4. 浏览器基线策略

### 4.1 当前门槛

- `Chromium`：必须通过，作为 Web MVP 默认质量门槛。
- `Firefox`：记录差异，不阻塞 MVP 合并。
- `Safari`：先通过 `webkit` 观察趋势；若 `webkit` 或真实 Safari 失败，单独建 issue 追踪。

### 4.2 建议记录格式

| 浏览器 | 自动化结果 | 手工结果 | 备注 |
| --- | --- | --- | --- |
| Chromium 最新版 | Pass / Fail | 可选 | 主基线，CI 必跑 |
| Firefox 最新版 | Pass / Fail | 建议 | 记录输入/渲染差异 |
| Safari 最新版 | WebKit 近似 | 建议必测 | 真实 Safari 负责最终确认 |

## 5. 手工复核步骤

如果你要在 Cloudflare Pages 预览地址上做人工回归，按下面顺序走：

1. 打开预览地址并进入 `/app`。  
   预期：出现主画布，而不是白屏或错误页。
2. 使用画笔连续绘制约 10 秒。  
   预期：线条连续，无明显断裂或卡死。
3. 切换橡皮擦擦除同一区域。  
   预期：擦除结果可见，且不会触发整页冻结。
4. 执行缩放，然后按住空格拖动画布。  
   预期：viewport 发生真实变化，交互连续。
5. 触发 Quick Export 导出 PNG。  
   预期：浏览器出现下载文件，文件名与导出配置一致。

## 6. 问题归类模板

发现问题时，优先按下列标签归类：

- `渲染`：线条不显示、缩放后内容错位、GPU/WebGPU 表现异常。
- `输入`：PointerEvent 丢点、拖动不连续、橡皮擦行为异常。
- `持久化`：设置刷新后丢失、本地状态未保存。
- `导出`：PNG 下载失败、导出内容错误、文件名或格式异常。

建议记录最少信息：

- 浏览器与版本
- 访问地址（本地 dev / Pages preview / production）
- 对应场景编号（1~5）
- 是否可稳定复现
- 控制台/页面报错摘要
