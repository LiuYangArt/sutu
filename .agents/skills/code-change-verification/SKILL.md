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
3. File-size guardrails for touched source files
4. A stable output contract for both humans and automations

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
node .agents/skills/code-change-verification/scripts/check_file_size_limits.mjs --json
```

## Profiles

1. `quick`
   - Default command: `pnpm verify:quick`
2. `standard`
   - Default command: `pnpm verify:standard`
   - Adds `cargo test --manifest-path src-tauri/Cargo.toml --lib` for Rust paths
3. `strict`
   - Default command: `pnpm verify:strict`

Extra guard:
- If changed files include `src-tauri/src/input/`, append:
  - `cargo check --manifest-path src-tauri/Cargo.toml --lib`

## Environment Overrides

- `VERIFY_QUICK_COMMAND`
- `VERIFY_STANDARD_COMMANDS` (split by `;`)
- `VERIFY_STRICT_COMMAND`
- `VERIFY_INPUT_RUST_CHECK_COMMAND`
- `VERIFY_RUST_LIB_TEST_COMMAND`
- `VERIFY_SKIP_FILE_SIZE_CHECK=true`
- `VERIFY_FILE_SIZE_COMMAND="<cmd>"`

File-size guard defaults:

- include paths: `src/**`, `src-tauri/**`, `scripts/**`, `.agents/skills/**`
- exclude paths: `docs/**`, `dist/**`, `target/**`, `node_modules/**`, tests
- thresholds:
  - warn: `500`
  - action: `800`
  - soft limit: `1000`
  - hard limit: `1500`

Threshold env overrides:

- `FILE_SIZE_GUARD_WARN_LINES`
- `FILE_SIZE_GUARD_ACTION_LINES`
- `FILE_SIZE_GUARD_SOFT_LIMIT_LINES`
- `FILE_SIZE_GUARD_HARD_LIMIT_LINES`
- `FILE_SIZE_GUARD_INCLUDE_REGEX`
- `FILE_SIZE_GUARD_EXCLUDE_REGEX`
- `FILE_SIZE_GUARD_EXTENSIONS`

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
      "status": "passed|failed|skipped|warning",
      "duration_ms": 1234
    }
  ],
  "failed_checks": ["typecheck"],
  "warnings": ["file-size-limits"],
  "guardrails": {
    "file_size": {
      "status": "success|warning|failed|skipped",
      "summary": "string",
      "over_limit_files": []
    }
  },
  "next_action": "string",
  "retry_command": "string"
}
```

`status` semantics:
- `success`: all required checks passed
- `success` may still include non-blocking guardrail warnings in `warnings`
- `failed`: at least one required check failed
- `skipped`: docs-only or no relevant source changes
