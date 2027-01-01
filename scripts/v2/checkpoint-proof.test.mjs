import { expect, it } from 'vitest';
import { confirmedBatch, durable, projectHash } from './checkpoint-proof.mjs';
import { half, paintReference } from './tile-numeric.mjs';

function batch() {
  return Array.from({ length: 10 }, (_, i) => ({
    kind: 'autoSave',
    stroke: 10 * (i + 1),
    ok: true,
    start: 1,
    persistStart: 2,
    end: 4,
    current: i === 9,
    originalHash: 'f'.repeat(64),
    recoveredHash: 'f'.repeat(64),
    receipt: {
      target: { docId: 'fixture', contentVersion: i },
      checkpointId: 'id' + i,
      persistedAt: 3,
      binding: i === 9 ? 'current' : 'superseded',
    },
  }));
}
it('distinguishes stored snapshots from the live checkpoint', () => {
  const jobs = batch();
  expect(confirmedBatch(jobs, true)).toBe(true);
  expect(jobs.filter((j) => j.current)).toHaveLength(1);
  jobs[5].recoveredHash = 'a'.repeat(64);
  expect(confirmedBatch(jobs, true)).toBe(false);
});
it.each([
  (j) => (j.error = 'disk failure'),
  (j) => (j.receipt.binding = 'unconfirmed'),
  (j) => (j.receipt.persistedAt = 0),
  (j) => (j.receipt.persistedAt = 5),
  (j) => (j.current = true),
  (j) => delete j.receipt,
  (j) => (j.stroke = 100),
])('does not credit incomplete or stale terminal save %#', (change) => {
  const job = batch()[0];
  change(job);
  expect(durable(job)).toBe(false);
});
it('includes the last encoded byte and layer identity in the digest', async () => {
  const layer = { type: 'raster', id: 'a', layerPngBytes: [137, ...Array(50).fill(0)] };
  const project = { width: 8192, height: 8192, dpi: 72, layers: [layer] };
  const expected = await projectHash(project);
  layer.layerPngBytes[50] = 1;
  expect(await projectHash(project)).not.toBe(expected);
  layer.layerPngBytes[50] = 0;
  layer.id = 'b';
  expect(await projectHash(project)).not.toBe(expected);
});
it('decodes binary16 and evaluates the paint and Bayer terms independently', () => {
  expect([0, 1, 0x3800, 0x3c00, 0xbc00].map(half)).toEqual([0, 2 ** -24, 0.5, 1, -1]);
  expect(() => half(0x7c00)).toThrow();
  const example = {
    x: 2914,
    y: 2540,
    scratch: 'rgba16float',
    compositeMode: 'paint',
    mask: 0,
    opacity: 1,
    applyDither: true,
    ditherStrength: 1,
    half: [0, 0x3800, 0x3c00, 0x3800],
    dst: [255, 255, 255, 255],
  };
  expect(paintReference(example).beforeQuantization).toEqual([127.125, 190.875, 254.625]);
});

it('crosses two quantization boundaries when one half-precision alpha step changes', () => {
  const fixture = {
    scratch: 'rgba16float',
    compositeMode: 'paint',
    mask: 0,
    opacity: 1,
    applyDither: true,
    ditherStrength: 1,
    dst: [255, 255, 255, 255],
  };
  for (const [x, y, low, channel, value] of [
    [2914, 2540, 14597, 1, 139],
    [2945, 2591, 14380, 2, 209],
  ]) {
    const evaluate = (a) => paintReference({ ...fixture, x, y, half: [12998, 13412, 14645, a] });
    expect(evaluate(low).nearest[channel]).toBe(value);
    expect(evaluate(low + 1).nearest[channel]).toBe(value - 1);
  }
});
