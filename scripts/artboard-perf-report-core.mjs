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

function quantile(sortedValues, q) {
  if (sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return sortedValues[0];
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

export function aggregateRecords(records, labels) {
  const targetLabels = new Set(labels.length > 0 ? labels : DEFAULT_LABELS);
  const groups = new Map();

  for (const record of records) {
    if (!targetLabels.has(record.label)) continue;
    const durationMs = Number(record.duration_ms);
    if (!Number.isFinite(durationMs)) continue;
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
      if (left.label === right.label) return left.p95_ms - right.p95_ms;
      return left.label.localeCompare(right.label);
    });
}

export function evaluateThresholds(report, thresholds) {
  const minimumSamples = Number(thresholds.minimum_samples ?? 20);
  const failures = [];
  const rowsByLabel = new Map(report.map((row) => [row.label, row]));
  for (const label of Object.keys(thresholds.labels ?? {})) {
    if (!rowsByLabel.has(label)) failures.push(`${label}: required label missing`);
  }
  for (const row of report) {
    const threshold = thresholds.labels?.[row.label];
    if (!threshold) continue;
    if (row.count < minimumSamples) failures.push(`${row.label}: count ${row.count} < ${minimumSamples}`);
    if (Number.isFinite(threshold.p95_ms) && row.p95_ms > threshold.p95_ms) {
      failures.push(`${row.label}: p95 ${row.p95_ms}ms > ${threshold.p95_ms}ms`);
    }
  }
  return failures;
}

export function roundMilliseconds(value) {
  return roundMs(value);
}
