import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';

const script = '.agents/skills/code-change-verification/scripts/verify_code_change.mjs';

function selectChecks(profile, paths) {
  const result = spawnSync(process.execPath, [script, '--profile', profile, '--paths', paths, '--json'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      VERIFY_SKIP_FILE_SIZE_CHECK: 'true',
      VERIFY_QUICK_COMMAND: 'true quick',
      VERIFY_STANDARD_COMMANDS: 'true standard',
      VERIFY_STRICT_COMMAND: 'true strict',
      VERIFY_INPUT_RUST_CHECK_COMMAND: 'true input-rust',
      VERIFY_RUST_LIB_TEST_COMMAND: 'true rust-lib',
    },
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout).checks.map(({ name, command }) => ({ name, command }));
}

describe('code change verification check selection', () => {
  afterEach(() => vi.restoreAllMocks());

  it('skips heavy checks for docs-only changes', () => {
    expect(selectChecks('standard', 'docs/testing-strategy.md')).toEqual([]);
  });

  it('selects one standard frontend entrypoint without duplicated subcommands', () => {
    expect(selectChecks('standard', 'src/utils/colorUtils.ts')).toEqual([
      { name: 'standard', command: 'true standard' },
    ]);
  });

  it('adds Rust lib tests for ordinary Rust changes', () => {
    expect(selectChecks('standard', 'src-tauri/src/core/formats/mod.rs')).toEqual([
      { name: 'standard', command: 'true standard' },
      { name: 'rust-lib-test', command: 'true rust-lib' },
    ]);
  });

  it('uses the mandatory input check for input-module changes', () => {
    expect(selectChecks('standard', 'src-tauri/src/input/mod.rs')).toEqual([
      { name: 'standard', command: 'true standard' },
      { name: 'rust-input-lib-check', command: 'true input-rust' },
    ]);
  });
});
