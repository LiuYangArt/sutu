---
name: web-preview-cleanup
description: Clean Cloudflare Pages preview deployments for a Git branch, including aliased deployments that require API force-delete (`?force=true`). Use when users ask to remove stale preview URLs, clean preview deployments after merge, run “cleanup web preview”, delete branch preview links, or when Wrangler reports “You cannot delete an aliased deployment”.
---

# Web Preview Cleanup

## Overview

Clean branch-scoped Cloudflare Pages preview deployments with a deterministic script.
Delete normal deployments with Wrangler first, then fallback to Cloudflare API force-delete for aliased deployments.

## Quick Start

Run from repository root:

```bash
node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs
```

Specify branch and project explicitly:

```bash
node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs --project-name sutu-web-mvp --branch feat/174-web-web-tauri-fallback
```

Dry run:

```bash
node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs --dry-run
```

Machine-readable output:

```bash
node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs --json
```

## Workflow

1. Resolve repository root and target branch (`--branch` or current branch).
2. Run `wrangler whoami --json` to verify auth and read account id.
3. List preview deployments from `wrangler pages deployment list --environment preview --json`.
4. Filter deployments by target branch.
5. Try `wrangler pages deployment delete <id> --force` for each deployment.
6. If deletion fails with alias error (`8000035` / aliased deployment), call Cloudflare API `DELETE .../deployments/<id>/?force=true`.
7. Print deleted ids and remaining preview URLs for quick verification.

## Output Contract

Return or print these fields whenever possible:

- `status`: `success | partial | failed`
- `summary`: one-line cleanup outcome
- `artifacts`: deleted ids and remaining URLs
- `next_action`: required follow-up (if any)
- `retry_command`: exact rerun command

## Safety Rules

- Scope cleanup to the specified branch only.
- Default project is `sutu-web-mvp`; override with `--project-name` when needed.
- Do not delete `production` environment deployments.
- Use `--dry-run` before destructive cleanup when branch targeting is uncertain.

## Failure Handling

- If `wrangler` is missing: install via `npm i -g wrangler`.
- If auth fails: run `wrangler login`.
- If API fallback cannot find token: export `CLOUDFLARE_API_TOKEN` or refresh Wrangler login.
- If branch cannot be resolved: pass `--branch <branch>`.

### scripts/
Use `scripts/cleanup_web_preview.mjs` as the deterministic entrypoint.
