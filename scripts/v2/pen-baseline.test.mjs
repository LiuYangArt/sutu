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
  it('applies the same Present checks and regression limits to the native host', () => {
    const candidate = fixture('native-windows');
    const before = fixture('tauri');
    expect(compare(before, candidate).regressions).toEqual([]);
    candidate.samples.at(-5).presentUs += 200;
    expect(compare(before, candidate).regressions).toEqual(['move.p99']);
    candidate.environment.endpoint = 'gpuComplete';
    expect(() => compare(before, candidate)).toThrow(/Present/);
    expect(() => compare(before, fixture('native-windows', 'macos'))).toThrow(/platform/);
    expect(() => compare(before, fixture('unrecognized'))).toThrow(/runtime/);
  });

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
