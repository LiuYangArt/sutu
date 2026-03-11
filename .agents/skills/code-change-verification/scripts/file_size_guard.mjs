import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function normalizePath(filePath) {
  return String(filePath || '').trim().replace(/\\/g, '/');
}

export function dedupePaths(paths) {
  return [...new Set(paths.map((item) => normalizePath(item)).filter(Boolean))];
}

export function parseIntegerEnv(name, fallbackValue) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) {
    return fallbackValue;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallbackValue;
}

export function buildThresholds() {
  return {
    warn: parseIntegerEnv('FILE_SIZE_GUARD_WARN_LINES', 500),
    action: parseIntegerEnv('FILE_SIZE_GUARD_ACTION_LINES', 800),
    soft: parseIntegerEnv('FILE_SIZE_GUARD_SOFT_LIMIT_LINES', 1000),
    hard: parseIntegerEnv('FILE_SIZE_GUARD_HARD_LIMIT_LINES', 1500),
  };
}

export function buildPolicy() {
  const includeRegex = new RegExp(
    process.env.FILE_SIZE_GUARD_INCLUDE_REGEX || '^(src/|src-tauri/|scripts/|\\.agents/skills/)',
  );
  const excludeRegex = new RegExp(
    process.env.FILE_SIZE_GUARD_EXCLUDE_REGEX ||
      '(^docs/|^dist/|^target/|^node_modules/|/__tests__/|\\.test\\.|\\.spec\\.|\\.feature\\.)',
  );
  const allowedExtensions = new Set(
    String(
      process.env.FILE_SIZE_GUARD_EXTENSIONS ||
        '.ts,.tsx,.js,.jsx,.mjs,.cjs,.mts,.cts,.rs,.sh,.ps1,.py,.bash,.zsh',
    )
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );

  return {
    includeRegex,
    excludeRegex,
    allowedExtensions,
  };
}

export function parseGitStatusPaths(stdout) {
  return dedupePaths(
    String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => {
        const payload = line.slice(3).trim();
        if (payload.includes(' -> ')) {
          return payload.split(' -> ').pop() || '';
        }
        return payload;
      }),
  );
}

export function countLines(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return 0;
  }
  if (normalized.endsWith('\n')) {
    const trimmed = normalized.slice(0, -1);
    return trimmed.length === 0 ? 0 : trimmed.split('\n').length;
  }
  return normalized.split('\n').length;
}

export function isRelevantSourceFile(filePath, policy = buildPolicy()) {
  const normalized = normalizePath(filePath);
  if (!normalized) {
    return false;
  }
  if (!policy.includeRegex.test(normalized)) {
    return false;
  }
  if (policy.excludeRegex.test(normalized)) {
    return false;
  }
  const extension = path.posix.extname(normalized).toLowerCase();
  return policy.allowedExtensions.has(extension);
}

export function readCurrentLineCount(repoRoot, filePath) {
  const absolutePath = path.join(repoRoot, filePath);
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return null;
  }
  return countLines(fs.readFileSync(absolutePath, 'utf8'));
}

export function readPreviousLineCount(repoRoot, filePath, baseRef = 'HEAD') {
  const result = spawnSync('git', ['show', `${baseRef}:${filePath}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.status !== 0) {
    return null;
  }
  return countLines(result.stdout || '');
}

export function resolveFileSizeGuardScriptPath(repoRoot) {
  return path.join(
    repoRoot,
    '.agents',
    'skills',
    'code-change-verification',
    'scripts',
    'check_file_size_limits.mjs',
  );
}

export function classifyFileSize(entry, thresholds) {
  const currentLines = entry.currentLines ?? 0;
  const previousLines = entry.previousLines ?? 0;
  const deltaLines = currentLines - previousLines;

  if (currentLines <= thresholds.warn) {
    return {
      severity: 'passed',
      policy: 'within-limit',
      action: 'No action required.',
    };
  }

  if (currentLines > thresholds.hard && deltaLines > 0) {
    return {
      severity: 'failed',
      policy: 'hard-limit-growth',
      action: 'Split the file before wrap-up; files above the hard limit cannot keep growing.',
    };
  }

  if (previousLines <= thresholds.soft && currentLines > thresholds.soft) {
    return {
      severity: 'failed',
      policy: 'new-soft-limit-breach',
      action: 'Split the file before wrap-up; this change pushed it past the soft limit.',
    };
  }

  if (currentLines > thresholds.soft) {
    if (deltaLines < 0) {
      return {
        severity: 'warning',
        policy: 'oversize-reduced',
        action: 'Continue reducing this file in follow-up work until it is below the soft limit.',
      };
    }
    if (deltaLines > 0) {
      return {
        severity: 'warning',
        policy: 'existing-oversize-growth',
        action: 'Prefer splitting this file in the same task before it grows further.',
      };
    }
    return {
      severity: 'warning',
      policy: 'existing-oversize-touched',
      action: 'Touched an oversize file; record follow-up split work if no structural cleanup was done.',
    };
  }

  if (currentLines > thresholds.action) {
    return {
      severity: 'warning',
      policy: deltaLines > 0 ? 'action-threshold-growth' : 'action-threshold',
      action: 'This file is entering the split-soon zone; plan a boundary cleanup before it crosses the soft limit.',
    };
  }

  return {
    severity: 'warning',
    policy: 'watch-threshold',
    action: 'This file is above the watch threshold; keep future changes modular.',
  };
}

export function summarizeFindings(findings) {
  if (findings.length === 0) {
    return {
      status: 'success',
      summary: 'All touched source files are within the configured file-size guardrails.',
      nextAction: 'Proceed with verification or wrap-up.',
      canCommit: true,
    };
  }

  const failed = findings.filter((item) => item.severity === 'failed');
  const warning = findings.filter((item) => item.severity === 'warning');

  if (failed.length > 0) {
    return {
      status: 'failed',
      summary: `${failed.length} touched file(s) violated the file-size guardrail and must be split before wrap-up.`,
      nextAction: failed[0].action,
      canCommit: false,
    };
  }

  return {
    status: 'warning',
    summary: `${warning.length} touched file(s) are above the watch/action threshold; structural follow-up is recommended.`,
    nextAction: warning[0].action,
    canCommit: true,
  };
}

export function formatFindingLine(finding) {
  const previous = finding.previousLines == null ? 'new' : String(finding.previousLines);
  const delta = finding.deltaLines > 0 ? `+${finding.deltaLines}` : String(finding.deltaLines);
  return `- ${finding.path}: ${finding.currentLines} lines (prev ${previous}, delta ${delta}) [${finding.policy}]`;
}
