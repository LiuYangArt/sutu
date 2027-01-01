import { requirePhysical } from './evidence.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const phases = ['down', 'move', 'up'];
const keys = [
  'platform',
  'machine',
  'build',
  'osVersion',
  'displayScale',
  'powerMode',
  'pixelFormat',
  'resourceHash',
  'tablet',
  'driver',
  'gpu',
  'refreshHz',
  'presetHash',
  'trajectoryHash',
  'loadHash',
  'clock',
  'presentSource',
  'scenario',
];
const backends = new Map([
  ['windows', 'wintab'],
  ['macos', 'macnative'],
]);

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

export function summarize(run, runtime) {
  const { environment: env, samples, counters } = run;
  const backend = backends.get(env.platform);
  requireEvidence(backend && env.runtime === runtime, 'Unexpected platform or runtime');
  requireEvidence(
    env.requestedBackend === backend && env.activeBackend === backend,
    'Native backend mismatch: expected ' + backend
  );
  for (const key of keys) {
    if (key === 'refreshHz') continue;
    requireEvidence(typeof env[key] === 'string' && env[key].trim(), 'Missing ' + key);
  }
  requireEvidence(Number.isFinite(env.refreshHz) && env.refreshHz > 0, 'Invalid refreshHz');
  requireEvidence(
    env.scenario === 'dual-wet-8k-v1' &&
      env.clock === 'monotonic-us' &&
      env.endpoint === 'present' &&
      env.width === 8192 &&
      env.height === 8192 &&
      env.dualBrush === true &&
      env.wetEdge === true &&
      env.autoSave === true &&
      env.backgroundExport === true,
    'Incomplete workload or missing Present endpoint'
  );
  for (const key of ['missingStrokes', 'stuckStrokes', 'mixedSources']) {
    requireEvidence(counters?.[key] === 0, 'Missing or nonzero counter: ' + key);
  }
  requireEvidence(Array.isArray(samples) && samples.length > 0, 'No samples');
  const timings = { down: [], move: [], up: [] };
  const strokes = new Set();
  let active = null;
  let moved = false;
  let previous = -1;
  let previousPresent = -1;
  for (const [index, sample] of samples.entries()) {
    const { strokeId, phase, source, driverUs, presentUs } = sample;
    requireEvidence(
      typeof strokeId === 'string' &&
        strokeId.trim() &&
        source === backend &&
        phases.includes(phase),
      'Invalid stroke, phase or source at ' + index
    );
    requireEvidence(
      Number.isSafeInteger(driverUs) &&
        Number.isSafeInteger(presentUs) &&
        driverUs >= 0 &&
        driverUs >= previous &&
        presentUs >= driverUs &&
        presentUs >= previousPresent,
      'Invalid clock at ' + index
    );
    previous = driverUs;
    previousPresent = presentUs;
    if (phase === 'down') {
      requireEvidence(active === null && !strokes.has(strokeId), 'Overlapping or duplicate stroke');
      strokes.add(strokeId);
      active = strokeId;
      moved = false;
    }
    requireEvidence(active === strokeId, 'Missing down or mismatched stroke');
    if (phase === 'move') moved = true;
    if (phase === 'up') {
      requireEvidence(moved, 'Missing continuous samples');
      active = null;
    }
    timings[phase].push((presentUs - driverUs) / 1000);
  }
  requireEvidence(
    active === null && strokes.size === counters.expectedStrokes,
    'Incomplete or unexpected stroke count'
  );
  requireEvidence(strokes.size >= 100, 'Insufficient data: need at least 100 complete strokes');
  const stats = {};
  for (const phase of phases) {
    const sorted = timings[phase].sort((a, b) => a - b);
    const p = (n) => sorted[Math.ceil((sorted.length * n) / 100) - 1];
    stats[phase] = { count: sorted.length, p50: p(50), p95: p(95), p99: p(99) };
  }
  return stats;
}

export function compare(baseline, candidate) {
  const before = summarize(baseline, 'tauri');
  const after = summarize(candidate, 'electron');
  for (const key of keys) {
    requireEvidence(
      baseline.environment[key] === candidate.environment[key],
      'Incompatible environment: ' + key
    );
  }
  const regressions = [];
  for (const phase of phases) {
    requireEvidence(before[phase].count === after[phase].count, 'Sample counts differ: ' + phase);
    for (const metric of ['p50', 'p95', 'p99']) {
      if (after[phase][metric] > before[phase][metric]) regressions.push(phase + '.' + metric);
    }
  }
  requireEvidence(
    baseline.samples.every((sample, i) => sample.phase === candidate.samples[i].phase),
    'Different sampling pattern within strokes'
  );
  return { before, after, regressions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (file) => {
    const run = JSON.parse(readFileSync(file, 'utf8'));
    requirePhysical(run);
    return run;
  };
  const [base, next] = process.argv.slice(2);
  requireEvidence(
    base && process.argv.length <= 4,
    'Usage: pnpm v2:pen <tauri.json> [electron.json]'
  );
  const baseline = read(base);
  const candidate = next ? read(next) : null;
  if (candidate)
    requireEvidence(
      candidate.calibration.traceId !== baseline.calibration.traceId &&
        candidate.calibration.ingressHash !== baseline.calibration.ingressHash &&
        candidate.calibration.osTraceSha256 !== baseline.calibration.osTraceSha256,
      'Reused capture'
    );
  const result = next ? compare(baseline, candidate) : { baseline: summarize(baseline, 'tauri') };
  console.log(
    JSON.stringify(
      {
        platform: baseline.environment.platform,
        unit: 'ms',
        uncertaintyMs: [baseline, candidate]
          .filter(Boolean)
          .map((r) => r.calibration.maxErrorUs / 1000),
        hardwareApproval: false,
        ...result,
      },
      null,
      2
    )
  );
  if (result.regressions?.length) process.exitCode = 1;
}
