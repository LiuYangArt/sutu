---
name: web-preview-deploy
description: Deploy the current Git branch web preview to Cloudflare Pages by invoking repository deploy entrypoints (`dev/dev.bat deploy-web` on Windows, `dev/dev.sh deploy-web` on macOS/Linux). Use when users ask to publish web changes for verification, request a branch preview URL, or mention phrases like “部署网页预览”, “deploy web preview”, “发布分支网页”, or “更新 Pages 预览地址”.
---

# Web Preview Deploy

Deploy web builds through repository-standard commands. Branch previews remain the default, while `main/master` switch to the explicit production command.
On Windows automation, prefer `dev/dev.ps1`; on macOS/Linux, invoke `dev/dev.sh`.

## Quick Start

Run from repository root:

```bash
node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs
```

Optional parameters:

```bash
node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs --project-name sutu-web-mvp --branch feat/xxx
```

Dry run:

```bash
node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs --dry-run
```

Machine-readable output:

```bash
node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs --json
```

## Workflow

1. Resolve current Git branch automatically when `--branch` is omitted.
2. If resolved branch is `main` or `master`, run `deploy-web-production`; otherwise run `deploy-web`.
3. For preview mode, set `CF_PAGES_BRANCH` to the resolved branch. For production mode, do not set `CF_PAGES_BRANCH`.
4. On Windows, invoke `powershell -NoProfile -ExecutionPolicy Bypass -File .\dev\dev.ps1 <command>`.
5. On macOS/Linux, invoke `./dev/dev.sh <command>`.
6. For production deploys, verify both the single-use deployment URL and `https://<project>.pages.dev` serve the new bundle before claiming success.

## Output Contract

Return or print these fields whenever possible:

- `status`: `success | failed`
- `summary`: one-line result
- `artifacts`: preview or production URL when available
- `next_action`: what the caller should do next
- `retry_command`: exact rerun command

## Safety Rules

- Default to preview deployment for non-`main/master` branches.
- Auto-deploy to production when branch is `main` or `master`, but use the explicit `deploy-web-production` command.
- On Windows non-interactive automation, prefer `dev/dev.ps1` over `dev/dev.bat`.
- Do not bypass repository entry points; keep deploys inside `dev/dev.ps1` / `dev/dev.sh`.

## Failure Handling

- If `wrangler` is missing: ask user to install `npm i -g wrangler`.
- If auth is missing: ask user to run `wrangler login`.
- If branch resolution fails: ask user to pass `-Branch`.
- If Cloudflare reports success but the deployment URL is unavailable or production still serves the old bundle:
  - treat the deploy as failed
  - check Cloudflare dashboard for a stuck `Queued` production deployment
  - delete it with `wrangler pages deployment delete <deployment-id> --project-name <project> --force`
  - rerun the same deploy command
- If both `dev/dev.ps1` and `dev/dev.sh` are missing: stop and report repository mismatch.

### scripts/
Use `scripts/deploy_web_preview.mjs` as the deterministic entrypoint.
