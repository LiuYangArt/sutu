import { describe, it, expect } from 'vitest';
import { compare, summarize } from './pen-baseline.mjs';

function fixture(runtime, platform = 'windows') {
  const source = platform === 'windows' ? 'wintab' : 'macnative';
  return {
    environment: {
      scenario: 'dual-wet-8k-v1',
      runtime,
      platform,
      build: 'synthetic',
      machine: 'A',
      osVersion: 'fixture',
      displayScale: '1x',
      powerMode: 'AC',
      pixelFormat: 'rgba8',
      resourceHash: 'a'.repeat(64),
      tablet: 'B',
      driver: 'C',
      gpu: 'D',
      refreshHz: 120,
      presetHash: 'E',
      trajectoryHash: 'F',
      loadHash: 'G',
      clock: 'monotonic-us',
      endpoint: 'present',
      presentSource: 'synthetic',
      requestedBackend: source,
      activeBackend: source,
      width: 8192,
      height: 8192,
      dualBrush: true,
      wetEdge: true,
      autoSave: true,
      backgroundExport: true,
    },
    counters: { expectedStrokes: 100, missingStrokes: 0, stuckStrokes: 0, mixedSources: 0 },
    samples: Array.from({ length: 100 }, (_, i) =>
      ['down', 'move', 'up'].map((phase, j) => {
        const driverUs = i * 100000 + j * 10000;
        return {
          source,
          strokeId: String(i),
          phase,
          driverUs,
          presentUs: driverUs + (i + 1) * 100,
        };
      })
    ).flat(),
  };
}

describe('native pen evidence', () => {
  it.each(['windows', 'macos'])('checks all nine metrics on %s', (platform) => {
    const before = fixture('tauri', platform);
    const after = fixture('electron', platform);
    expect(compare(before, after).regressions).toEqual([]);
    expect(summarize(before, 'tauri').down).toEqual({ count: 100, p50: 5, p95: 9.5, p99: 9.9 });
    after.samples.at(-5).presentUs += 200;
    expect(compare(before, after).regressions).toEqual(['move.p99']);
  });
  it.each([
    [(r) => (r.environment.activeBackend = 'pointerevent'), /backend/],
    [(r) => (r.environment.endpoint = 'gpuComplete'), /Present/],
    [(r) => (r.environment.autoSave = false), /workload/],
    [(r) => (r.samples[1].source = 'pointerevent'), /source/],
    [(r) => r.samples.pop(), /Incomplete/],
    [(r) => (r.samples[1].presentUs = 0), /clock/],
    [(r) => (r.samples[0].presentUs = 99999), /clock/],
    [(r) => r.counters.stuckStrokes++, /stuck/],
    [
      (r) => {
        r.samples.splice(3);
        r.counters.expectedStrokes = 1;
      },
      /Insufficient/,
    ],
  ])('rejects invalid evidence %#', (mutate, reason) => {
    const run = fixture('tauri');
    mutate(run);
    expect(() => summarize(run, 'tauri')).toThrow(reason);
  });
  it('rejects redistributed move samples with identical total counts', () => {
    const before = fixture('tauri');
    const after = fixture('electron');
    before.samples.splice(1, 0, { ...before.samples[1] });
    after.samples.splice(4, 0, { ...after.samples[4] });
    expect(() => compare(before, after)).toThrow(/sampling pattern/);
  });
  it('refuses cross-machine comparisons', () => {
    const next = fixture('electron');
    next.environment.machine = 'Other';
    expect(() => compare(fixture('tauri'), next)).toThrow(/machine/);
  });
});

import { joinPresent } from './join-present.mjs';
it('joins by window generation, stroke and sequence, never nearest GPU timestamp', () => {
  const run = fixture('tauri', 'macos');
  const rows = run.samples.map((sample, i) => ({
    ...sample,
    traceId: 'test',
    event: 'driver',
    windowId: 1,
    generation: 2,
    strokeId: Number(sample.strokeId) + 1,
    seq: i + 1,
  }));
  const data = {
    ...run,
    calibration: { traceId: 'test', method: 'fixture', maxErrorUs: 4 },
    inputs: rows,
    frames: rows
      .map((row) => ({ ...row, frameId: row.seq, basis: 'fixture', event: 'present' }))
      .reverse(),
  };
  expect(joinPresent(data).samples[0].frameId).toBe(1);
  data.frames[0].event = 'gpuComplete';
  expect(() => joinPresent(data)).toThrow(/Present/);
  data.frames[0].event = 'present';
  data.frames[0].generation++;
  expect(() => joinPresent(data)).toThrow(/Unmatched/);
  data.frames[0].generation--;
  data.frames.push(data.frames[0]);
  expect(() => joinPresent(data)).toThrow(/duplicate/);
});
