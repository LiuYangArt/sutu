import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { calibrate, tickCalibration } from './clock.mjs';
import { assemble, displayedUs, requirePhysical, resources } from './evidence.mjs';
import { joinPresent } from './join-present.mjs';
const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const probes = Array.from({ length: 16 }, (_, i) => ({
  startUs: 1000 + i * 100,
  endUs: 1020 + i * 100,
  nativeUs: 1010 + i * 100,
}));
function fixture() {
  const head = 'a'.repeat(40);
  const host = {
    runtime: 'tauri',
    activeBackend: 'macnative',
    requestedBackend: 'macnative',
    ok: true,
    clock: { probes },
  };
  const settings = { width: 8192, height: 8192, dualBrushEnabled: true, wetEdgeEnabled: true };
  const spec = { seed: 17021, size: 8192, warmup: 10, count: 100, interval: 10, idleMs: 2100 };
  const profile = { dualBrushEnabled: true, wetEdgeEnabled: true },
    path = Array(110).fill([1, 2]);
  const hashes = { presetHash: hash(profile), trajectoryHash: hash(path), loadHash: hash(spec) };
  const workload = {
    traceId: 'fixture',
    profile,
    path,
    spec,
    ...hashes,
    endPresetHash: hash(profile),
    jobs: Array.from({ length: 10 }, (_, i) =>
      ['autoSave', 'export'].map((kind) => ({
        stroke: (i + 1) * 10,
        kind,
        ok: true,
        start: 9999,
        end: 10100,
        current: true,
        persistStart: 10000,
        receipt: {
          checkpointId: 'c' + i,
          persistedAt: 10050,
          binding: 'current',
          target: { docId: 'fixture', contentVersion: i },
        },
        hash: head + 'a'.repeat(24),
      }))
    ).flat(),
    points: [],
    submits: [],
  };
  const capture = {
    host,
    initial: settings,
    final: settings,
    warmup: 10,
    startUs: 9000,
    endClock: { probes },
    rows: [],
    workload,
  };
  const raw = { head, synthetic: false, endpoint: 'renderer-ingress', capture };
  const trace = {
    physicalTablet: true,
    synthetic: false,
    traceId: 'fixture',
    osTraceSha256: hash('raw-trace'),
    driverOffsetUs: 0,
    driverErrorUs: 0,
    environment: {
      runtime: 'tauri',
      platform: 'macos',
      build: head,
      activeBackend: 'macnative',
      requestedBackend: 'macnative',
      presentSource: 'Metal-presentedTime',
      machine: 'A',
      osVersion: 'fixture',
      displayScale: '1x',
      powerMode: 'AC',
      pixelFormat: 'rgba8',
      resourceHash: hash(resources(profile)),
      tablet: 'B',
      driver: 'C',
      gpu: 'D',
      refreshHz: 60,
      ...hashes,
      scenario: 'dual-wet-8k-v1',
      clock: 'monotonic-us',
      endpoint: 'present',
      width: 8192,
      height: 8192,
      dualBrush: true,
      wetEdge: true,
      autoSave: true,
      backgroundExport: true,
    },
    counters: { expectedStrokes: 100, missingStrokes: 0, stuckStrokes: 0, mixedSources: 0 },
    displays: [],
    links: [],
  };
  for (let i = 0; i < 300; i++) {
    const seq = i + 1,
      receivedUs = 10000 + i * 100;
    const identity = { strokeId: Math.floor(i / 3) + 1, seq, pointerId: 1, bufferEpoch: 0 };
    const row = {
      x: i,
      y: i,
      pressure: 0.3,
      ...identity,
      phase: ['down', 'move', 'up'][i % 3],
      source: 'macnative',
      receivedUs,
      driverUs: receivedUs - 1,
      deviceUs: receivedUs,
      hostUs: receivedUs,
    };
    capture.rows.push(row);
    workload.points.push({ ...row, at: receivedUs + 1 });
    const marker = 'sutu-submit-fixture-' + seq;
    const surface = { surfaceId: 'window-surface', compositorToken: 'token-' + seq };
    workload.submits.push({ marker, id: seq, at: receivedUs + 2, points: seq });
    trace.links.push({
      marker,
      ...surface,
      ...identity,
      synthetic: false,
      windowId: 1,
      generation: 1,
      pointIndex: i,
      submitId: seq,
      frameId: seq,
      basis: 'first-visible-content',
      driverRawUs: row.driverUs,
    });
    trace.displays.push({
      ...surface,
      windowId: 1,
      generation: 1,
      synthetic: false,
      event: 'present',
      frameId: seq,
      presentedTime: (receivedUs + 10) / 1e6,
    });
  }
  trace.ingressHash = hash(raw);
  return [raw, trace];
}
describe('platform evidence parsing (fixtures only)', () => {
  it('uses a conservative midpoint bracket', () => {
    expect(calibrate(probes)).toMatchObject({ offsetUs: 0, errorUs: 1010 });
    expect(() => calibrate(probes.slice(0, 2))).toThrow();
    expect(() => calibrate([...probes, probes[0]])).toThrow();
  });
  it('parses displayed QPC with integer arithmetic', () => {
    const f = {
      frameId: 3,
      event: 'present',
      synthetic: false,
      finalState: 'Presented',
      displayedQpc: 32000001,
      frequency: 10000000,
    };
    expect(displayedUs(f, 'windows')).toBe(3200000);
    expect(() => displayedUs({ ...f, finalState: 'Discarded' }, 'windows')).toThrow();
  });
  it('joins all samples and refuses marked synthetic output', () => {
    const run = joinPresent(assemble(...fixture()));
    expect(run.samples).toHaveLength(300);
    expect(() => requirePhysical({ ...run, synthetic: true })).toThrow();
  });
  it.each([
    (r) => (r.synthetic = true),
    (r) => delete r.capture.workload.jobs[0].receipt,
    (r) => (r.capture.workload.jobs[0].receipt.binding = 'unconfirmed'),
    (r) => (r.capture.workload.jobs[0].receipt.checkpointId = 'c1'),
    (r) => (r.capture.workload.jobs[0].receipt.target.docId = 'other'),
    (r) => {
      const j = r.capture.workload.jobs.at(-2);
      j.current = false;
      j.receipt.binding = 'superseded';
    },
    (r) => (r.capture.workload.jobs[2].ok = false),
    (r, t) => (t.links[0].marker = 'sutu-submit-other-1'),
    (r, t) => (t.links[0].compositorToken = 'wrong'),
    (r, t) => t.displays[0].windowId++,
    (r, t) => t.displays[0].generation++,
    (r, t) => (t.displays[0].surfaceId = 'wrong'),
    (r, t) => delete t.osTraceSha256,
    (r, t) => (t.displays[0].event = 'gpuComplete'),
    (r, t) => (t.displays[0].event = 'rAF'),
    (r, t) => t.displays.push(t.displays[0]),
    (r, t) => t.links[2].seq++,
    (r, t) => (t.links[0].submitId = 0),
    (r, t) => t.links.pop(),
    (r, t) => t.links[0].pointIndex++,
    (r, t) => (t.links[0].synthetic = true),
    (r) => r.capture.workload.jobs.forEach((j) => (j.ok = false)),
    (r) => (r.capture.rows[2].driverUs = null),
    (r) => r.capture.workload.jobs.forEach((j) => (j.end = 1)),
    (r) => r.capture.rows[1].bufferEpoch++,
    (r) => r.capture.workload.spec.seed++,
  ])('fails closed %#', (change) => {
    const [raw, t] = fixture();
    change(raw, t);
    t.ingressHash = hash(raw);
    expect(() => assemble(raw, t)).toThrow();
  });
});

it('rejects incompatible tick domains and accounts for coarse ticks', () => {
  const a = { nativeUs: 100000, tickUs: 90000, afterUs: 100002 };
  expect(tickCalibration([a])).toEqual({ driverOffsetUs: 10001, driverErrorUs: 17001 });
  expect(() => tickCalibration([a, { ...a, tickUs: 200000 }])).toThrow();
});
