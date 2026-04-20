#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_LABELS = [
  'enter click -> mode switch',
  'enter canvas project load',
  'canvas shell mount',
  'canvas layer hydrate',
  'enter canvas total',
  'enter click -> first interactive stroke ready',
  'return click -> mode switch',
  'return click -> preview refreshed in memory',
  'return to board total',
  'browse move frame',
  'browse pan frame',
  'browse commit transform',
  'browse commit viewport',
];

function parseArgs(argv) {
  const args = {
    file: null,
    dir: null,
    json: false,
    labels: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (current === '--file') {
      args.file = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (current === '--dir') {
      args.dir = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (current === '--label') {
      const next = argv[index + 1] ?? '';
      args.labels.push(next);
      index += 1;
      continue;
    }
    if (current === '--json') {
      args.json = true;
    }
  }
  return args;
}

function resolveDefaultLogDir() {
  const configDir =
    process.env.SUTU_APP_CONFIG_DIR ??
    process.env.SUTU_CONFIG_DIR ??
    path.join(os.homedir(), 'Library', 'Application Support', 'com.sutu');
  return path.join(configDir, 'logs');
}

function resolveTargetFile(args) {
  if (args.file) {
    return path.resolve(args.file);
  }

  const logDir = path.resolve(args.dir ?? resolveDefaultLogDir());
  if (!existsSync(logDir) || !statSync(logDir).isDirectory()) {
    throw new Error(`Perf 日志目录不存在: ${logDir}`);
  }

  const latestFile = readdirSync(logDir)
    .filter((name) => /^artboard-perf-.*\.ndjson$/i.test(name))
    .map((name) => ({
      name,
      fullPath: path.join(logDir, name),
      mtimeMs: statSync(path.join(logDir, name)).mtimeMs,
    }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];

  if (!latestFile) {
    throw new Error(`未找到 artboard-perf 日志文件: ${logDir}`);
  }

  return latestFile.fullPath;
}

function readRecords(filePath) {
  const content = readFileSync(filePath, 'utf8');
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`第 ${index + 1} 行不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
}

function quantile(sortedValues, q) {
  if (sortedValues.length === 0) {
    return null;
  }
  if (sortedValues.length === 1) {
    return sortedValues[0];
  }
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(sortedValues.length * q) - 1)
  );
  return sortedValues[index];
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function buildGroupKey(record) {
  const parts = [record.label];
  for (const key of [
    'runtime',
    'cache_state',
    'cache_source',
    'project_source',
    'interaction',
    'path',
    'status',
  ]) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') {
      parts.push(`${key}=${record[key]}`);
    }
  }
  return parts.join(' | ');
}

function aggregateRecords(records, labels) {
  const targetLabels = new Set(labels.length > 0 ? labels : DEFAULT_LABELS);
  const groups = new Map();

  for (const record of records) {
    if (!targetLabels.has(record.label)) {
      continue;
    }
    const durationMs = Number(record.duration_ms);
    if (!Number.isFinite(durationMs)) {
      continue;
    }
    const key = buildGroupKey(record);
    const current = groups.get(key) ?? {
      label: record.label,
      dimensions: Object.fromEntries(
        ['runtime', 'cache_state', 'cache_source', 'project_source', 'interaction', 'path', 'status']
          .filter((name) => record[name] !== undefined && record[name] !== null && record[name] !== '')
          .map((name) => [name, record[name]])
      ),
      values: [],
    };
    current.values.push(durationMs);
    groups.set(key, current);
  }

  return Array.from(groups.values())
    .map((group) => {
      const values = [...group.values].sort((left, right) => left - right);
      return {
        label: group.label,
        dimensions: group.dimensions,
        count: values.length,
        p50_ms: roundMs(quantile(values, 0.5) ?? 0),
        p95_ms: roundMs(quantile(values, 0.95) ?? 0),
        max_ms: roundMs(values[values.length - 1] ?? 0),
        min_ms: roundMs(values[0] ?? 0),
      };
    })
    .sort((left, right) => {
      if (left.label === right.label) {
        return left.p95_ms - right.p95_ms;
      }
      return left.label.localeCompare(right.label);
    });
}

function formatDimensions(dimensions) {
  const entries = Object.entries(dimensions);
  if (entries.length === 0) {
    return 'default';
  }
  return entries.map(([key, value]) => `${key}=${value}`).join(', ');
}

function printHumanReport(report, filePath) {
  process.stdout.write(`artboard-perf report\n`);
  process.stdout.write(`source: ${filePath}\n\n`);
  for (const row of report) {
    process.stdout.write(`${row.label}\n`);
    process.stdout.write(`  scope: ${formatDimensions(row.dimensions)}\n`);
    process.stdout.write(
      `  count=${row.count} p50=${row.p50_ms}ms p95=${row.p95_ms}ms max=${row.max_ms}ms min=${row.min_ms}ms\n\n`
    );
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = resolveTargetFile(args);
  const records = readRecords(filePath);
  const report = aggregateRecords(records, args.labels);

  if (report.length === 0) {
    throw new Error(`未在 ${filePath} 中找到可聚合的性能记录`);
  }

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          source: filePath,
          count: report.length,
          rows: report,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  printHumanReport(report, filePath);
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `[artboard-perf-report] ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
}
