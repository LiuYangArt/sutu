#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  buildPolicy,
  buildThresholds,
  classifyFileSize,
  dedupePaths,
  formatFindingLine,
  isRelevantSourceFile,
  normalizePath,
  parseGitStatusPaths,
  readCurrentLineCount,
  readPreviousLineCount,
  resolveFileSizeGuardScriptPath,
  summarizeFindings,
} from './file_size_guard.mjs';

function parseArgs(argv) {
  const options = {
    repoRoot: process.cwd(),
    json: false,
    paths: [],
    baseRef: 'HEAD',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo-root') {
      options.repoRoot = path.resolve(String(argv[index + 1] || '').trim() || process.cwd());
      index += 1;
      continue;
    }
    if (arg === '--paths') {
      options.paths = String(argv[index + 1] || '')
        .split(',')
        .map((item) => normalizePath(item))
        .filter(Boolean);
      index += 1;
      continue;
    }
    if (arg === '--base-ref') {
      options.baseRef = String(argv[index + 1] || '').trim() || 'HEAD';
      index += 1;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node .agents/skills/code-change-verification/scripts/check_file_size_limits.mjs [options]',
      '',
      'Options:',
      '  --repo-root <path>',
      '  --paths "fileA,fileB"',
      '  --base-ref <git-ref>',
      '  --json',
    ].join('\n'),
  );
}

function runGit(repoRoot, args) {
  return spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

function getChangedFiles(repoRoot) {
  const statusResult = runGit(repoRoot, ['status', '--porcelain']);
  if (statusResult.status === 0) {
    const files = parseGitStatusPaths(statusResult.stdout);
    if (files.length > 0) {
      return files;
    }
  }

  const attempts = [
    ['diff', '--name-only', 'HEAD'],
    ['diff', '--name-only', '--cached'],
    ['show', '--name-only', '--pretty='],
  ];

  for (const args of attempts) {
    const result = runGit(repoRoot, args);
    if (result.status !== 0) {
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

function collectFindings(repoRoot, files, baseRef) {
  const policy = buildPolicy();
  const thresholds = buildThresholds();
  const findings = [];
  const checkedFiles = [];

  for (const filePath of files) {
    const normalized = normalizePath(filePath);
    if (!isRelevantSourceFile(normalized, policy)) {
      continue;
    }
    const currentLines = readCurrentLineCount(repoRoot, normalized);
    if (currentLines == null) {
      continue;
    }
    const previousLines = readPreviousLineCount(repoRoot, normalized, baseRef);
    const classification = classifyFileSize({ currentLines, previousLines }, thresholds);
    checkedFiles.push(normalized);

    if (classification.severity === 'passed') {
      continue;
    }

    findings.push({
      path: normalized,
      currentLines,
      previousLines,
      deltaLines: currentLines - (previousLines ?? 0),
      severity: classification.severity,
      policy: classification.policy,
      action: classification.action,
    });
  }

  return { findings, checkedFiles, thresholds };
}

function renderHumanOutput(payload) {
  process.stdout.write(`[file-size-guard] status=${payload.status}\n`);
  process.stdout.write(`[file-size-guard] checked_files=${payload.checked_files.length}\n`);
  process.stdout.write(
    `[file-size-guard] thresholds=warn:${payload.thresholds.warn},action:${payload.thresholds.action},soft:${payload.thresholds.soft},hard:${payload.thresholds.hard}\n`,
  );
  process.stdout.write(`[file-size-guard] summary=${payload.summary}\n`);
  if (payload.over_limit_files.length > 0) {
    for (const finding of payload.over_limit_files) {
      process.stdout.write(`[file-size-guard] ${formatFindingLine(finding)}\n`);
    }
  }
  if (payload.next_action) {
    process.stdout.write(`[file-size-guard] next_action=${payload.next_action}\n`);
  }
  if (payload.retry_command) {
    process.stdout.write(`[file-size-guard] retry_command=${payload.retry_command}\n`);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = options.paths.length > 0 ? options.paths : getChangedFiles(options.repoRoot);
  const { findings, checkedFiles, thresholds } = collectFindings(options.repoRoot, files, options.baseRef);
  const summary = summarizeFindings(findings);

  const payload = {
    status: checkedFiles.length === 0 ? 'skipped' : summary.status,
    summary:
      checkedFiles.length === 0
        ? 'No relevant source files matched the file-size guard.'
        : summary.summary,
    thresholds,
    checked_files: checkedFiles,
    over_limit_files: findings,
    next_action:
      checkedFiles.length === 0 ? 'No action required.' : summary.nextAction,
    retry_command:
      `node ${JSON.stringify(resolveFileSizeGuardScriptPath(options.repoRoot))} --repo-root ${JSON.stringify(options.repoRoot)} --json`,
    can_commit: checkedFiles.length === 0 ? true : summary.canCommit,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    renderHumanOutput(payload);
  }

  if (payload.status === 'failed') {
    process.exit(1);
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[file-size-guard] fatal: ${message}\n`);
  process.exit(1);
}
