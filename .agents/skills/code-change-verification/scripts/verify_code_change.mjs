#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  dedupePaths,
  normalizePath,
  parseGitStatusPaths,
  resolveFileSizeGuardScriptPath,
} from './file_size_guard.mjs';

function parseArgs(argv) {
  const options = {
    profile: 'standard',
    repoRoot: process.cwd(),
    json: false,
    paths: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--profile') {
      options.profile = String(argv[index + 1] || '').trim().toLowerCase();
      index += 1;
      continue;
    }
    if (arg === '--repo-root') {
      options.repoRoot = path.resolve(String(argv[index + 1] || '').trim() || process.cwd());
      index += 1;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--paths') {
      options.paths = String(argv[index + 1] || '')
        .split(',')
        .map((item) => item.trim().replace(/\\/g, '/'))
        .filter(Boolean);
      index += 1;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!['quick', 'standard', 'strict'].includes(options.profile)) {
    throw new Error(`Unsupported profile: ${options.profile}`);
  }
  return options;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node .agents/skills/code-change-verification/scripts/verify_code_change.mjs [options]',
      '',
      'Options:',
      '  --profile <quick|standard|strict>',
      '  --repo-root <path>',
      '  --paths "fileA,fileB"',
      '  --json',
    ].join('\n'),
  );
}

function runCommand(command, repoRoot) {
  const startedAt = Date.now();
  const result = spawnSync(command, {
    cwd: repoRoot,
    shell: true,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: Date.now() - startedAt,
  };
}

function runNodeScript(scriptPath, args, repoRoot) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: Date.now() - startedAt,
  };
}

function getChangedFiles(repoRoot) {
  const statusResult = runCommand('git status --porcelain', repoRoot);
  if (statusResult.ok) {
    const files = parseGitStatusPaths(statusResult.stdout);
    if (files.length > 0) {
      return files;
    }
  }

  const attempts = [
    ['git diff --name-only HEAD'],
    ['git diff --name-only --cached'],
    ['git show --name-only --pretty='],
  ];

  for (const [command] of attempts) {
    const result = runCommand(command, repoRoot);
    if (!result.ok) {
      continue;
    }
    const files = String(result.stdout || '')
      .split(/\r?\n/)
      .map((item) => normalizePath(item))
      .filter(Boolean);
    if (files.length > 0) {
      return dedupePaths(files);
    }
  }
  return [];
}

function isDocsOnly(files) {
  if (files.length === 0) {
    return true;
  }
  return files.every((file) => {
    if (file.startsWith('docs/')) {
      return true;
    }
    if (file.endsWith('.md') || file.endsWith('.txt')) {
      return true;
    }
    if (file.startsWith('.github/ISSUE_TEMPLATE/')) {
      return true;
    }
    return false;
  });
}

function buildChecks(profile, files) {
  const checks = [];
  const quickCommand = process.env.VERIFY_QUICK_COMMAND || 'pnpm verify:quick';
  const strictCommand = process.env.VERIFY_STRICT_COMMAND || 'pnpm verify:strict';
  const standardCommands = String(process.env.VERIFY_STANDARD_COMMANDS || 'pnpm verify:standard')
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean);
  const inputRustCheckCommand =
    process.env.VERIFY_INPUT_RUST_CHECK_COMMAND || 'cargo check --manifest-path src-tauri/Cargo.toml --lib';

  if (profile === 'quick') {
    checks.push({ name: 'quick', command: quickCommand });
  } else if (profile === 'strict') {
    checks.push({ name: 'strict', command: strictCommand });
  } else {
    for (const command of standardCommands) {
      const name = command.includes('typecheck') ? 'typecheck' : command.includes('test') ? 'test' : 'standard';
      checks.push({ name, command });
    }
  }

  const touchesInputModule = files.some((file) => file.startsWith('src-tauri/src/input/'));
  const touchesRust = files.some((file) => file.startsWith('src-tauri/'));
  if (touchesInputModule && profile !== 'strict') {
    checks.push({ name: 'rust-input-lib-check', command: inputRustCheckCommand });
  } else if (touchesRust && profile === 'standard') {
    checks.push({
      name: 'rust-lib-test',
      command:
        process.env.VERIFY_RUST_LIB_TEST_COMMAND ||
        'cargo test --manifest-path src-tauri/Cargo.toml --lib',
    });
  }

  return checks;
}

function renderHumanSummary(result, changedFiles) {
  process.stdout.write(`[verify] profile=${result.profile}\n`);
  process.stdout.write(`[verify] changed_files=${changedFiles.length}\n`);
  if (changedFiles.length > 0) {
    process.stdout.write(`[verify] sample=${changedFiles.slice(0, 8).join(', ')}\n`);
  }
  process.stdout.write(`[verify] status=${result.status}\n`);
  for (const check of result.checks) {
    process.stdout.write(
      `[verify] check=${check.name} status=${check.status} duration_ms=${check.duration_ms} command="${check.command}"\n`,
    );
  }
  process.stdout.write(`[verify] summary=${result.summary}\n`);
  if (result.warnings.length > 0) {
    process.stdout.write(`[verify] warnings=${result.warnings.join(',')}\n`);
  }
  if (result.retry_command) {
    process.stdout.write(`[verify] retry_command=${result.retry_command}\n`);
  }
}

function runFileSizeGuard(repoRoot, changedFiles) {
  if (String(process.env.VERIFY_SKIP_FILE_SIZE_CHECK || '').trim() === 'true') {
    return null;
  }

  const explicitCommand = String(process.env.VERIFY_FILE_SIZE_COMMAND || '').trim();
  if (explicitCommand) {
    return runCommand(explicitCommand, repoRoot);
  }

  const scriptPath = resolveFileSizeGuardScriptPath(repoRoot);
  if (!fs.existsSync(scriptPath)) {
    return null;
  }

  return runNodeScript(
    scriptPath,
    ['--repo-root', repoRoot, '--paths', changedFiles.join(','), '--json'],
    repoRoot,
  );
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const repoRoot = options.repoRoot;
  const changedFiles = options.paths.length > 0 ? options.paths : getChangedFiles(repoRoot);

  const result = {
    status: 'success',
    summary: '',
    profile: options.profile,
    checks: [],
    failed_checks: [],
    warnings: [],
    guardrails: {},
    next_action: '',
    retry_command: '',
  };

  if (isDocsOnly(changedFiles)) {
    result.status = 'skipped';
    result.summary = 'Docs-only or no source changes detected; heavy verification skipped.';
    result.next_action = 'Run strict profile manually if this change affects runtime behavior.';
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    renderHumanSummary(result, changedFiles);
    return;
  }

  const fileSizeGuard = runFileSizeGuard(repoRoot, changedFiles);
  if (fileSizeGuard) {
    let payload = null;
    try {
      payload = JSON.parse(String(fileSizeGuard.stdout || '{}'));
    } catch {
      payload = null;
    }

    if (!payload) {
      result.status = 'failed';
      result.failed_checks.push('file-size-limits');
      result.summary = 'Verification failed because the file-size guard returned invalid JSON.';
      result.next_action = 'Inspect the file-size guard output and fix the script before rerunning verification.';
      result.retry_command = `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile ${options.profile}`;
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stderr.write(fileSizeGuard.stdout);
        process.stderr.write(fileSizeGuard.stderr);
        renderHumanSummary(result, changedFiles);
      }
      process.exit(1);
    }

    result.guardrails.file_size = payload;
    const checkStatus =
      payload.status === 'failed'
        ? 'failed'
        : payload.status === 'warning'
          ? 'warning'
          : payload.status === 'skipped'
            ? 'skipped'
            : 'passed';
    result.checks.push({
      name: 'file-size-limits',
      command: explicitFileSizeCommand(repoRoot, changedFiles),
      status: checkStatus,
      duration_ms: fileSizeGuard.durationMs,
    });

    if (payload.status === 'failed' || !fileSizeGuard.ok) {
      result.status = 'failed';
      result.failed_checks.push('file-size-limits');
      result.summary = payload.summary || 'File-size guard failed.';
      result.next_action = payload.next_action || 'Split the affected files before rerunning verification.';
      result.retry_command = payload.retry_command || `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile ${options.profile}`;
      if (!options.json) {
        process.stdout.write(fileSizeGuard.stdout);
        process.stderr.write(fileSizeGuard.stderr);
      }
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        renderHumanSummary(result, changedFiles);
      }
      process.exit(1);
    }

    if (payload.status === 'warning') {
      result.warnings.push('file-size-limits');
    }

    if (!options.json && fileSizeGuard.stdout) {
      process.stdout.write(fileSizeGuard.stdout);
      process.stderr.write(fileSizeGuard.stderr);
    }
  }

  const checks = buildChecks(options.profile, changedFiles);
  for (const check of checks) {
    const commandResult = runCommand(check.command, repoRoot);
    const status = commandResult.ok ? 'passed' : 'failed';
    result.checks.push({
      name: check.name,
      command: check.command,
      status,
      duration_ms: commandResult.durationMs,
    });

    if (!commandResult.ok) {
      result.status = 'failed';
      result.failed_checks.push(check.name);
      result.summary = `Verification failed at ${check.name}.`;
      result.next_action = `Inspect output and rerun: ${check.command}`;
      result.retry_command = `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile ${options.profile}`;
      if (!options.json) {
        process.stderr.write(commandResult.stdout);
        process.stderr.write(commandResult.stderr);
      }
      break;
    }

    if (!options.json) {
      process.stdout.write(commandResult.stdout);
      process.stderr.write(commandResult.stderr);
    }
  }

  if (result.status === 'success') {
    if (result.warnings.length > 0) {
      result.summary = 'All required verification checks passed, with guardrail warnings.';
      result.next_action =
        result.guardrails.file_size?.next_action || 'Resolve guardrail warnings before future growth pushes files past the limit.';
    } else {
      result.summary = 'All required verification checks passed.';
      result.next_action = 'Proceed with wrap-up or PR update.';
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    renderHumanSummary(result, changedFiles);
  }

  if (result.status === 'failed') {
    process.exit(1);
  }
}

function explicitFileSizeCommand(repoRoot, changedFiles) {
  const explicitCommand = String(process.env.VERIFY_FILE_SIZE_COMMAND || '').trim();
  if (explicitCommand) {
    return explicitCommand;
  }
  const scriptPath = resolveFileSizeGuardScriptPath(repoRoot);
  return `${process.execPath} ${JSON.stringify(scriptPath)} --repo-root ${JSON.stringify(repoRoot)} --paths ${JSON.stringify(changedFiles.join(','))} --json`;
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[verify] fatal: ${message}\n`);
  process.exit(1);
}
