# Cloudflare Pages Web 部署运行手册

> 适用范围：`sutu` 仓库 Web 预览与生产发布  
> 默认 Pages 项目：`sutu-web-mvp`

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
dev\create_pages_project.bat sutu-web-mvp main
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
- 若显式设置 `CF_PAGES_BRANCH=main`，将作为生产部署。

## 4. 分支清理：删除 preview 部署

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

## 5. Release：自动生产部署

使用发布助手：

```cmd
dev\publish_release.bat
```

当前流程为：

1. 版本升级与打 tag  
2. `git push --follow-tags`  
3. 自动执行 Web 生产部署到 `main`（默认项目 `sutu-web-mvp`）

## 6. 失败排查

- `wrangler` 不存在：
  - `npm i -g wrangler`
- 未登录或登录过期：
  - `wrangler login`
- 项目名错误：
  - `wrangler pages project list --json`
- 生产部署失败但 release 已推送：
  - 修复后手动执行：
    - `set CF_PAGES_PROJECT=sutu-web-mvp`
    - `set CF_PAGES_BRANCH=main`
    - `dev\dev.bat deploy-web`
