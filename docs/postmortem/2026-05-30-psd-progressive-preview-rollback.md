# PSD progressive preview rollback

## Symptom

After adding the PSD/ORA progressive open path, a PSD open caused the desktop app to exit without a visible terminal or useful crash log. The user also reported that showing the flattened preview first did not noticeably improve the experience.

## Root cause / decision

The progressive shell-preview path added a second open phase before the real layer decode. For the tested PSD, shell preview still took about 474 ms while full layer load took about 918 ms, so the UX win was too small for the extra complexity and crash/debug surface.

## Fix

Reverted the uncommitted progressive preview / `flattenedImage` shell-open changes. Kept the previously committed raw RGBA LZ4 PSD/ORA loading optimization.

## Verification

Run after rollback:

- `pnpm typecheck`
- `pnpm vitest run src/stores/__tests__/file.autosave.test.ts src/stores/__tests__/file.webFormats.test.ts`
- `cargo check --manifest-path src-tauri/Cargo.toml --lib`
- `cargo test --manifest-path crates/sutu-core-formats/Cargo.toml`
- `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json`

## Follow-up

Future crash investigation should start by launching dev/release with stdout and stderr redirected to a known artifact path, because the current app log only captured startup performance records.
