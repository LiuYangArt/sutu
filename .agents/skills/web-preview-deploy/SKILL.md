---
name: web-preview-deploy
description: Deploy the current Git branch web preview to Cloudflare Pages by invoking repository deploy entrypoints (`dev/dev.bat deploy-web` on Windows, `dev/dev.sh deploy-web` on macOS/Linux). Use when users ask to publish web changes for verification, request a branch preview URL, or mention phrases like “部署网页预览”, “deploy web preview”, “发布分支网页”, or “更新 Pages 预览地址”.
---

# Web Preview Deploy

Deploy web builds through repository-standard commands. Branch previews remain the default, while `main/master` auto-target production.
On Windows, invoke `dev/dev.bat deploy-web`; on macOS/Linux, invoke `dev/dev.sh deploy-web`.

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
2. If resolved branch is `main` or `master`, deploy production by leaving `CF_PAGES_BRANCH` empty.
3. Otherwise set `CF_PAGES_BRANCH` to the branch name for preview deployment.
4. Invoke `dev/dev.bat deploy-web` (Windows) or `dev/dev.sh deploy-web` (macOS/Linux).
5. Return deployment output and URL to the user.

## Output Contract

Return or print these fields whenever possible:

- `status`: `success | failed`
- `summary`: one-line result
- `artifacts`: preview or production URL when available
- `next_action`: what the caller should do next
- `retry_command`: exact rerun command

## Safety Rules

- Default to preview deployment for non-`main/master` branches.
- Auto-deploy to production when branch is `main` or `master`.
- Do not bypass `dev/dev.bat` / `dev/dev.sh`; keep repository entry points.

## Failure Handling

- If `wrangler` is missing: ask user to install `npm i -g wrangler`.
- If auth is missing: ask user to run `wrangler login`.
- If branch resolution fails: ask user to pass `-Branch`.
- If both `dev/dev.bat` and `dev/dev.sh` are missing: stop and report repository mismatch.

### scripts/
Use `scripts/deploy_web_preview.mjs` as the deterministic entrypoint.
