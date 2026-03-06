# Issue #184 计划文档：Web 入口页落地方案

**日期**：2026-03-06  
**状态**：Draft（待实现）  
**关联 Issue**：#184 / https://github.com/LiuYangArt/sutu/issues/184  
**部署目标**：Cloudflare Pages Web 站点根路径  
**计划置信度**：0.90（高）

## 1. 直接结论

针对 #184，采用“**Web 根路径入口页 + `/app` 网页绘图页 + Tauri 直入 App**”的最小清晰方案：

1. Cloudflare Pages 的根路径 `/` 先展示入口页。
2. 用户点击 `Open Web App` 后进入 `/app`，再加载现有网页端绘图应用。
3. `Download Desktop` 和 `Report Issue` 作为外链按钮存在于入口页。
4. Tauri 运行时继续直接启动 `App`，不显示入口页。

结论上，本需求不需要先引入完整路由框架；优先使用轻量入口壳层和原生路径切换完成。

## 2. 目标与冻结约束

### 2.1 本次目标

1. 为 Web 版本提供一个统一入口页，降低首次访问理解成本。
2. 保持网页端“先介绍、后进入绘图”的清晰路径。
3. 为后续版本说明、已知限制、帮助链接预留稳定承载位。
4. 不影响桌面端现有启动路径。

### 2.2 冻结约束

1. 入口页只作用于 Web 运行目标，不改 Tauri 启动行为。
2. 用户可见文案全部走 i18n，并同步补齐 `en-US` / `zh-CN`。
3. 三个按钮保持简洁、可 CSS 落地、**禁止描边按钮**。
4. MVP 不依赖一张整页 AI 图做最终实现，优先抽象为 CSS 版式与少量纹理资源。

## 3. 信息架构与用户流

### 3.1 页面结构

入口页建议拆成 4 个稳定区域：

1. **Hero 品牌区**
   - `SUTU / 速涂`
   - 一行简短副标题
2. **主操作区**
   - `Open Web App`
   - `Download Desktop`
   - `Report Issue`
3. **信息提示区**
   - `Version Notes`
   - `Known Limitations`
   - `Help`
4. **背景氛围层**
   - 暗色块面
   - 低透明度笔刷纹理
   - 有节制的版式装饰块

### 3.2 按钮行为（冻结）

1. `Open Web App`
   - 行为：进入网页端绘图应用
   - 建议地址：`/app`
2. `Download Desktop`
   - 外链：`https://github.com/LiuYangArt/sutu-releases`
3. `Report Issue`
   - 外链：`https://github.com/LiuYangArt/sutu-releases/issues`

### 3.3 用户流

1. 用户访问根路径 `/`
   - 看到入口页
2. 点击 `Open Web App`
   - 进入 `/app`
   - 加载现有绘图界面
3. 刷新 `/app`
   - 仍保持在网页端 App，而不是跳回入口页
4. Tauri 启动
   - 直接进入 App，不走入口页

## 4. 方案对比

### 方案 A：轻量壳层 + 原生路径切换（推荐）

**效果/用途**：在不引入额外路由依赖的前提下，实现 `/` 与 `/app` 两个页面态。  

做法：

1. 在入口层新增 `WebEntryShell`。
2. 根据 `runtime + pathname` 决定渲染 `LandingPage` 还是 `App`。
3. 点击 `Open Web App` 时使用 `history.pushState` 或 `location.assign('/app')` 进入应用页。

优点：

1. 改动小，符合当前仓库“不先引入大框架”的节奏。
2. `/app` 可刷新、可直达、可分享。
3. 保持 Tauri 路径完全隔离。

缺点：

1. 需要自己维护一个很薄的路径分发逻辑。
2. 后续若页面继续增多，可能再演进到路由库。

### 方案 B：仅用本地状态切页

**效果/用途**：根路径一直是同一个 URL，点击后只在内存里切换到 App。  

优点：

1. 实现最省事。
2. 完全不碰路径系统。

缺点：

1. 刷新后会回到入口页。
2. 无法稳定直达 Web App 页面。
3. 对 Cloudflare 上的实际产品体验不够好。

### 方案 C：引入 `react-router`

**效果/用途**：建立正式路由系统，未来可继续扩展更多站点页面。  

优点：

1. 语义完整，适合后续继续长页面演进。
2. 维护多个路径会更标准。

缺点：

1. 当前只做一个入口页，投入偏大。
2. 会扩大本次改动面与回归面。

**结论**：本期推荐方案 A；方案 B 只作为兜底，方案 C 留给入口页明确扩张后再考虑。

## 5. 推荐落点与文件级实现草案

### 5.1 入口层

当前状态：

1. `src/main.tsx` 直接渲染 `App`
2. `src/platform/runtime.ts` 已可判定 `web | tauri`

推荐新增：

1. `src/web-entry/WebEntryShell.tsx`
   - 负责按 `runtime + pathname` 分发页面
2. `src/web-entry/WebLandingPage.tsx`
   - 入口页主体
3. `src/web-entry/webEntry.css` 或等价样式文件
   - 落地入口页样式

推荐改动：

1. `src/main.tsx`
   - 从直接渲染 `App` 改为渲染 `WebEntryShell`
2. `src/locales/en-US.json`
3. `src/locales/zh-CN.json`

### 5.2 页面分发逻辑

推荐规则：

1. `runtime === 'tauri'`
   - 永远渲染 `App`
2. `runtime === 'web' && pathname === '/'`
   - 渲染入口页
3. `runtime === 'web' && pathname === '/app'`
   - 渲染 `App`
4. 其余未知路径
   - 可先回退到入口页或 `/app`，本期推荐回退到入口页并保守记录

### 5.3 外链策略

1. Desktop / Issue 按钮使用标准外链打开。
2. Web 环境直接 `<a href>` 即可。
3. 后续如需统一外链能力，可复用 runtime adapter，但本期不强制绑定。

## 6. 视觉落地策略

### 6.1 设计冻结

基于已生成且用户认可的方向，入口页视觉规则冻结如下：

1. 整体偏暗色调，背景以黑、炭灰、深灰为主。
2. 允许有少量暖珊瑚红/橙红色版式强调块。
3. 背景存在笔刷纹理、擦痕、贴纸感装饰，但不喧宾夺主。
4. `SUTU / 速涂` 为主视觉核心，可复杂，但必须可读。
5. 三个按钮必须是**实心、无描边、简洁统一**。

### 6.2 CSS 与资源的边界

优先使用 CSS 实现：

1. 大色块布局
2. 背景渐变与透明叠层
3. 按钮、排版、间距、阴影
4. 信息区展开/折叠样式

仅在必要时引入图片资源：

1. 低透明度笔刷纹理贴图
2. Logo 的特殊笔触遮罩
3. 极少量纸胶带/颗粒噪点素材

### 6.3 资源建议

若实现阶段发现 CSS 难以表达质感，可额外准备：

1. `1~2` 张低分辨率深色笔刷纹理图
2. `1` 个 Logo 特效辅助纹理

这些资源可继续通过图片生成技能获取，但**只作为纹理辅料**，不建议整页背景大图直铺。

## 7. i18n 与文案策略

### 7.1 新增文案范围

至少新增以下 key：

1. `webEntry.hero.title`
2. `webEntry.hero.subtitle`
3. `webEntry.cta.openWebApp`
4. `webEntry.cta.downloadDesktop`
5. `webEntry.cta.reportIssue`
6. `webEntry.info.versionNotes`
7. `webEntry.info.knownLimitations`
8. `webEntry.info.help`

### 7.2 文案要求

1. 英文为默认语言。
2. 中文同步补齐。
3. 不新增硬编码 UI 文案。

## 8. 测试与验收

### 8.1 自动化验证

建议新增以下测试：

1. `WebEntryShell`
   - Web + `/` -> 渲染入口页
   - Web + `/app` -> 渲染 `App`
   - Tauri + `/` -> 仍直接渲染 `App`
2. `WebLandingPage`
   - 三个按钮文案与目标地址正确
   - 不显示硬编码文本 key

### 8.2 手动验证步骤

1. 本地运行 `pnpm dev:frontend`
   - 打开根路径 `/`
   - 预期：看到入口页
2. 点击 `Open Web App`
   - 预期：进入 `/app` 且成功加载绘图应用
3. 刷新 `/app`
   - 预期：仍在绘图应用
4. 点击 `Download Desktop`
   - 预期：打开 release 页面
5. 点击 `Report Issue`
   - 预期：打开 issues 页面
6. 在桌面端运行 `pnpm dev`
   - 预期：仍直接进入 App，不显示入口页

### 8.3 Cloudflare Pages 验收

1. preview 部署成功
2. 根路径显示入口页
3. `/app` 可独立访问
4. 无白屏与关键未捕获异常

## 9. 实施拆分建议

### 阶段 1：入口壳层与路径分发

1. 新增 `WebEntryShell`
2. 改 `src/main.tsx`
3. 打通 `/` 与 `/app`

### 阶段 2：入口页静态内容与样式

1. 落地 Hero
2. 落地按钮与信息区
3. 落地暗色背景与纹理层

### 阶段 3：i18n 与链接校验

1. 补 key
2. 接入按钮链接
3. 补单测

### 阶段 4：Cloudflare 验证

1. 本地构建 `pnpm build:dev`
2. preview 部署
3. 手动验收 `/` 与 `/app`

## 10. 风险与规避

1. **风险：入口页逻辑污染桌面端**
   - 规避：所有分发逻辑收敛在入口壳层，以 runtime 为第一分支条件。
2. **风险：视觉稿过度依赖位图**
   - 规避：先 CSS 化，图片资源只用于纹理补充。
3. **风险：后续多页面需求膨胀**
   - 规避：本期保持轻量路径分发；若页面数量增长，再评估正式路由。
4. **风险：Cloudflare 刷新 `/app` 行为异常**
   - 规避：在实施阶段核对 Pages SPA fallback 配置，保证刷新可回到前端入口。

## 11. 完成定义（DoD）

满足以下条件可视为 #184 完成：

1. Cloudflare Pages 根路径先显示入口页。
2. 点击 `Open Web App` 能进入网页端绘图应用。
3. `Download Desktop` / `Report Issue` 链接正确。
4. Tauri 启动路径完全不受影响。
5. 新文案全部走 i18n。
6. 按钮视觉保持简洁且无描边。
7. 本地与 preview 验证通过。

---

按本计划实施后，#184 将以最小改动把 Web 站点从“直接进入复杂编辑器”升级为“先入口、后进入绘图”的清晰结构，同时不会把桌面端路径和运行时边界重新搅乱。
