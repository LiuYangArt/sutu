import { it, expect } from 'vitest';
import { firstPixelDifference, replayMeta } from './replay.mjs';
it('uses an indexed engine clock without mutating ingress', () => {
  const raw = { phase: 'move', timestampMs: 1123, hostTimeUs: 987654321, deviceTimeUs: 23456789 };
  const a = replayMeta(raw, 1, 17021);
  const b = replayMeta({ ...raw, timestampMs: 6000 }, 1, 17021);
  expect(a).toEqual(b);
  expect(a.phase).toBe(raw.phase);
  expect(raw.hostTimeUs).toBe(987654321);
  const next = replayMeta(raw, 2, 17021);
  expect(next.hostTimeUs - a.hostTimeUs).toBe(18000);
  expect(next.deviceTimeUs - a.deviceTimeUs).toBe(18000);
  expect(a.randomSeed).not.toBe(next.randomSeed);
});
it('finds the first missing or changed RGBA pixel across row boundaries', () => {
  const a = { background: 0, changed: [2, 77, 8195, 90] };
  const b = { background: 0, changed: [2, 77, 8196, 90] };
  expect(firstPixelDifference(a, b)).toEqual({ x: 3, y: 1, left: 90, right: 0 });
  expect(firstPixelDifference(b, a)).toEqual({ x: 3, y: 1, left: 0, right: 90 });
  expect(firstPixelDifference(a, a)).toBeNull();
  expect(firstPixelDifference({ ...a, truncated: true }, b)).toBeNull();
});
