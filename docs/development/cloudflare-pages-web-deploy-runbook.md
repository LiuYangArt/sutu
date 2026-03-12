# Cloudflare Pages Web 部署运行手册

> 适用范围：`sutu` 仓库 Web 预览与生产发布  
> 默认 Pages 项目：`sutu-web-mvp`
> 当前约定 production branch：`master`

## 1. URL 类型说明

- `https://<hash>.sutu-web-mvp.pages.dev`
  - 单次部署快照 URL（通常用于 preview）
  - 每次部署都会变化
- `https://sutu-web-mvp.pages.dev`
  - 项目生产域名
  - 始终指向当前生产版本

## 2. 首次初始化（只做一次）

### 2.1 登录 Cloudflare

```cmd
wrangler login
wrangler whoami
```

### 2.2 创建 Pages 项目（推荐脚本）

```cmd
dev\create_pages_project.bat
```

或指定名称/生产分支：

```cmd
dev\create_pages_project.bat sutu-web-mvp master
```

脚本特性：

- 若项目已存在，会自动跳过创建（幂等）。
- 成功后会输出域名和下一步命令。

## 3. 日常开发：发布 preview

```cmd
set CF_PAGES_PROJECT=sutu-web-mvp
dev\dev.bat deploy-web
```

行为说明：

- `deploy-web` 会构建 Web 包并发布到 Pages。
- 分支输入留空时，默认使用当前 Git 分支作为 `--branch`（preview）。
- `deploy-web` 不再承担生产部署职责；若目标分支等于 production branch，会直接报错。

## 4. 生产发布：显式 production 命令

```cmd
set CF_PAGES_PROJECT=sutu-web-mvp
dev\dev.bat deploy-web-production
```

PowerShell automation / non-interactive 推荐入口：

```powershell
$env:CF_PAGES_PROJECT = "sutu-web-mvp"
powershell -NoProfile -ExecutionPolicy Bypass -File .\dev\dev.ps1 deploy-web-production
```

行为说明：

- `deploy-web-production` 会先构建 Web 包，再显式以 `master` 作为 `--branch` 执行 Pages 部署。
- 命令要求当前 Git 分支必须是 production branch（默认 `master`），否则直接失败，避免误发。
- 部署完成后应同时验证：
  - 单次 deployment URL 可访问
  - `https://sutu-web-mvp.pages.dev` 已切到新 bundle，而不是只返回 `200`
- 生产地址固定为：
  - `https://sutu-web-mvp.pages.dev`

## 5. 分支清理：删除 preview 部署

删除当前分支的 preview：

```cmd
dev\dev.bat cleanup-web-preview
```

删除指定分支的 preview：

```cmd
dev\dev.bat cleanup-web-preview feat/your-branch
```

说明：

- 如果该分支从未部署过 preview，脚本会自动跳过并返回成功。
- `task-workflow` 的 `task-wrap-up` 已支持自动检测该清理脚本并执行（仅在 merge 成功后触发）。
- 该自动清理能力依赖本地 `task-workflow` skill 版本；若在其他机器未注入该版本，请手动执行 `dev\dev.bat cleanup-web-preview`。

## 6. Release：自动生产部署

使用发布助手：

```cmd
dev\publish_release.bat
```

当前流程为：

1. 版本升级与打 tag  
2. `git push --follow-tags`  
3. 自动执行 Web 生产部署到 `master`（默认项目 `sutu-web-mvp`）

## 7. 失败排查

- `wrangler` 不存在：
  - `npm i -g wrangler`
- 未登录或登录过期：
  - `wrangler login`
- 项目名错误：
  - `wrangler pages project list --json`
- Dashboard 显示 `Queued / Waiting for other builds to finish`，但 deployment URL 不可访问：
  - 先列出 production deployments：
    - `wrangler pages deployment list --project-name sutu-web-mvp --environment production --json`
  - 删除卡住的 deployment：
    - `wrangler pages deployment delete <deployment-id> --project-name sutu-web-mvp --force`
  - 重新发布 production：
    - `powershell -NoProfile -ExecutionPolicy Bypass -File .\dev\dev.ps1 deploy-web-production`
- 生产部署失败但 release 已推送：
  - 修复后手动执行：
    - `set CF_PAGES_PROJECT=sutu-web-mvp`
    - `set CF_PAGES_PRODUCTION_BRANCH=master`
    - `dev\dev.bat deploy-web-production`
