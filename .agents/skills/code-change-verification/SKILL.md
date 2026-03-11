---
name: code-change-verification
description: Verify code changes with deterministic command profiles and a machine-readable output contract. Use for any source/workflow/script change before completion claims.
---

# Code Change Verification

## Overview

Run deterministic verification commands before claiming a change is complete.
This skill provides:

1. Profile-based checks (`quick`, `standard`, `strict`)
2. Auto-skip on docs-only changes
3. A stable output contract for both humans and automations

## When To Use

Use this skill when:

- Code changes touch `src/**`, `src-tauri/**`, `scripts/**`, `.github/workflows/**`
- You need evidence before saying "fixed" or "ready"
- CI-like verification is needed in local runs

## Entry Point

Run from repository root:

```bash
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard
```

Examples:

```bash
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile strict --json
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --paths "src/foo.ts,scripts/bar.mjs" --json
```

## Profiles

1. `quick`
   - Default command: `pnpm typecheck`
2. `standard`
   - Default commands: `pnpm typecheck`, `pnpm test`
3. `strict`
   - Default command: `pnpm check:all`

Extra guard:
- If changed files include `src-tauri/src/input/`, append:
  - `cargo check --manifest-path src-tauri/Cargo.toml --lib`

## Environment Overrides

- `VERIFY_QUICK_COMMAND`
- `VERIFY_STANDARD_COMMANDS` (split by `;`)
- `VERIFY_STRICT_COMMAND`
- `VERIFY_INPUT_RUST_CHECK_COMMAND`

## Output Contract

When `--json` is enabled, output JSON:

```json
{
  "status": "success|failed|skipped",
  "summary": "string",
  "profile": "quick|standard|strict",
  "checks": [
    {
      "name": "typecheck",
      "command": "pnpm typecheck",
      "status": "passed|failed|skipped",
      "duration_ms": 1234
    }
  ],
  "failed_checks": ["typecheck"],
  "next_action": "string",
  "retry_command": "string"
}
```

`status` semantics:
- `success`: all required checks passed
- `failed`: at least one required check failed
- `skipped`: docs-only or no relevant source changes
