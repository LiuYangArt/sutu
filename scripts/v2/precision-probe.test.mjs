import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { precisionProbe } from './precision-probe.mjs';
import { imageDiff } from './compare-snapshots.mjs';

it('never patches real input or full workloads', () => {
  expect(precisionProbe(undefined, true, true)).toBeUndefined();
  for (const args of [
    ['both', false, true],
    ['primary', true, false],
    ['invalid', true, true],
  ])
    expect(() => precisionProbe(...args)).toThrow();
});
it.each(['primary', 'secondary', 'both'])(
  'limits %s rounding to the selected analytic brushes',
  (mode) => {
    const transform = precisionProbe(mode, true, true);
    for (const [name, kind] of [
      ['computeBrush', 'primary'],
      ['computeDualMask', 'secondary'],
    ]) {
      const file = 'src/gpu/shaders/' + name + '.wgsl';
      const code = readFileSync(file, 'utf8');
      expect(transform(code, file)).toBeUndefined();
      const changed = transform(code, file + '?raw');
      if (mode === kind || mode === 'both') {
        expect(changed).toContain('unpack2x16float(pack2x16float');
        expect(() => transform('drift', file + '?raw')).toThrow();
      } else expect(changed).toBeUndefined();
    }
  }
);
it('counts a one-level change and fails closed on incomplete pixels', () => {
  const image = { changed: [300, 254], background: 255, truncated: false };
  expect(imageDiff(image, { ...image, changed: [] })).toMatchObject({
    count: 1,
    maxChannelDelta: 1,
  });
  expect(() => imageDiff(image, { ...image, truncated: true })).toThrow();
});
