# dev 目录

此目录包含开发辅助脚本。

## 使用方式

### macOS / Linux (Shell)

```bash
# 给脚本执行权限（首次）
chmod +x dev/dev.sh dev/dev.command dev/ios_dev.sh dev/ios_dev.command dev/publish_release.sh dev/publish_release.command

# 菜单模式
./dev/dev.sh
./dev/ios_dev.sh

# 命令模式
./dev/dev.sh bootstrap
./dev/dev.sh dev
./dev/dev.sh dev-frontend   # 仅启动前端 Vite，适合验证网页端
./dev/dev.sh check
./dev/dev.sh build-release   # macOS: 产出 .app/.dmg；Linux: 仅 release 二进制
./dev/dev.sh deploy-web      # 部署网页预览（默认当前分支）
./dev/dev.sh deploy-web-production  # 部署网页生产环境（仅允许 production 分支）
./dev/dev.sh doctor
./dev/ios_dev.sh bootstrap   # 检查环境 + 初始化 iOS 工程
./dev/ios_dev.sh dev         # 真机调试（自动 --host）
./dev/ios_dev.sh open        # 打开 Xcode 进行 iOS 调试

# 发布助手（菜单）
./dev/publish_release.sh
```

在 macOS Finder 中也可以双击 `dev/dev.command`、`dev/ios_dev.command` 或 `dev/publish_release.command` 打开菜单。
如果是在终端里调用，也可以直接透传命令，例如：`./dev/dev.command dev-frontend`。

## 发布配置文档

- macOS 发布 secrets 配置：`docs/development/macos-release-secrets.md`
- Web 发布（Cloudflare Pages MVP）：`docs/development/cloudflare-pages-mvp-deploy.md`
- Web 部署运行手册（创建/预览/清理/生产）：`docs/development/cloudflare-pages-web-deploy-runbook.md`

`dev\publish_release.bat` 在 `git push --follow-tags` 成功后，会自动执行一次 Cloudflare Pages 生产部署（默认项目 `sutu-web-mvp`，分支 `master`）。

### PowerShell (推荐)

```powershell
# 安装依赖
.\dev\dev.ps1 install

# 启动开发服务器
.\dev\dev.ps1 dev

# 构建项目
.\dev\dev.ps1 build

# 构建发布版
.\dev\dev.ps1 build-release

# 运行测试
.\dev\dev.ps1 test

# 运行所有检查
.\dev\dev.ps1 check

# 格式化代码
.\dev\dev.ps1 format

# 清理构建产物
.\dev\dev.ps1 clean
```

### CMD

```cmd
dev\dev.bat install
dev\dev.bat dev
dev\dev.bat build
dev\dev.bat deploy-web
dev\dev.bat deploy-web-production
dev\issue.bat
dev\issue.bat today
dev\issue.bat workflow-full
```

Cloudflare Pages 一键部署（Windows CMD）：

```cmd
REM 发布当前分支的 preview
dev\dev.bat deploy-web

REM 或预设项目名（避免每次输入）
set CF_PAGES_PROJECT=your-pages-project
dev\dev.bat deploy-web

REM 显式指定 preview 分支
set CF_PAGES_BRANCH=feat/your-branch
dev\dev.bat deploy-web

REM 发布 production（默认 production 分支 = master）
set CF_PAGES_PROJECT=sutu-web-mvp
dev\dev.bat deploy-web-production

REM 清理当前分支的 Pages preview 部署
dev\dev.bat cleanup-web-preview
```

说明：

- 该命令仅在部署时注入 `VITE_RUNTIME_TARGET=web`，不会改动本地 Tauri `dev/build` 流程。
- 首次使用前需先执行 `wrangler login` 并确保 Pages 项目已在 Cloudflare 创建。
- `deploy-web` 现在只用于 preview；生产发布必须使用 `deploy-web-production`。
- `cleanup-web-preview` 默认清理当前分支；也可传分支名：`dev\dev.bat cleanup-web-preview feat/xxx`

创建 Pages 项目（幂等，已存在会自动跳过）：

```cmd
dev\create_pages_project.bat
dev\create_pages_project.bat sutu-web-mvp master
```

## Issue 自动化助手

新增 `dev\issue.bat`，支持菜单模式（双击）和命令模式。

常用命令：

```cmd
dev\issue.bat today
dev\issue.bat triage-readonly
dev\issue.bat workflow-incremental
dev\issue.bat workflow-full
dev\issue.bat workflow-retry
```

说明：

- `triage-readonly` 是本地安全演练，不会改线上 issue。
- `triage-incremental` / `triage-full` 会改线上 issue 标签/评论，脚本内有二次确认。

## 快捷方式

可以在项目根目录创建快捷方式：

```powershell
# 创建别名 (添加到 $PROFILE)
function pb { & "$PSScriptRoot\dev\dev.ps1" @args }
```

然后就可以用 `pb dev`、`pb build` 等命令。
