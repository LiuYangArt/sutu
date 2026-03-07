# Cloudflare Pages MVP 部署指南（Web）

> 适用范围：Issue #173 阶段 A（首次上线 + 基础绘画可用）  
> 目标：最短路径获得可公网访问的 Web 预览地址
> 建议同时阅读：`docs/development/cloudflare-pages-web-deploy-runbook.md`（包含创建项目、预览清理、release 自动生产部署）

## 1. 不影响本地包的约束

- 本流程仅用于 Web 构建与发布。
- 本地 Tauri 开发/打包命令不变：`pnpm dev`、`pnpm build`。
- 仅在执行 `dev\dev.bat deploy-web` 时注入 `VITE_RUNTIME_TARGET=web`。
- 默认情况下不会改写任何桌面构建配置。

## 2. 你需要手动完成的事项（一次性）

1. 在 Cloudflare 控制台创建 Pages 项目（或确认已有项目）。
2. 完成 Cloudflare 账号登录：`wrangler login`。
3. 确认项目名（Pages project name），后续部署会用到。

> 说明：首次仓库授权、域名绑定、DNS 配置属于平台权限操作，需手动处理。

## 3. 一键部署（Windows）

### 3.1 菜单方式

1. 运行：`dev\dev.bat`
2. 选择菜单项：`deploy-web`
3. 按提示输入：
   - `Cloudflare Pages project name`
   - `Deploy branch`（可留空；留空默认当前 Git 分支，生成 preview）

### 3.2 命令方式

```cmd
dev\dev.bat deploy-web
```

### 3.3 免输入变量（可选）

```cmd
set CF_PAGES_PROJECT=your-pages-project
set CF_PAGES_BRANCH=main
dev\dev.bat deploy-web
```

清理某个分支的 preview 部署：

```cmd
dev\dev.bat cleanup-web-preview
dev\dev.bat cleanup-web-preview feat/your-branch
```

## 4. 脚本实际执行内容

1. 检查本机是否存在 `wrangler`。
2. 检查 Cloudflare 登录状态（`wrangler whoami`）。
3. 以 Web 运行时标识构建：
   - `VITE_RUNTIME_TARGET=web`
   - `pnpm run build:dev`
4. 校验 `dist/index.html` 存在。
5. 执行：
   - `wrangler pages deploy dist --project-name <name>`
   - 或带分支 `--branch <branch>`

## 5. MVP 验收清单（手动）

1. 打开 Pages 线上地址，确认非白屏且主画布可见。
2. 画笔连续绘制 10 秒，观察是否断线或卡死。
3. 切换橡皮擦可正常擦除轨迹。
4. 缩放/平移画布可用，无阻塞性错误。

### 5.1 本地自动化冒烟（推荐先跑）

```bash
pnpm test:e2e:web-smoke
```

### 5.2 跨浏览器基线复测

```bash
pnpm exec playwright install chromium firefox webkit
pnpm test:e2e:web-smoke:baseline
```

详细说明见：`docs/testing/2026-03-07-web-mvp-smoke-baseline.md`

## 6. 常见问题

### 6.1 `wrangler` 不存在

- 安装：`npm i -g wrangler`

### 6.2 未登录 Cloudflare

- 执行：`wrangler login`

### 6.3 项目名错误导致部署失败

- 在 Cloudflare Pages 控制台核对项目名，重新运行部署命令。
