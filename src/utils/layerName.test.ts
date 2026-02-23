import { describe, expect, it } from 'vitest';
import { getNextAutoLayerName } from './layerName';

describe('getNextAutoLayerName', () => {
  it('returns Layer 1 when only background exists', () => {
    const nextName = getNextAutoLayerName([{ name: 'Background', isBackground: true }], 'Layer');
    expect(nextName).toBe('Layer 1');
  });

  it('increments by max non-background Layer suffix', () => {
    const nextName = getNextAutoLayerName(
      [{ name: 'Background', isBackground: true }, { name: 'Layer 1' }, { name: 'Layer 2' }],
      'Layer'
    );
    expect(nextName).toBe('Layer 3');
  });

  it('supports localized base names', () => {
    const nextName = getNextAutoLayerName(
      [{ name: '背景', isBackground: true }, { name: '图层 1' }, { name: '图层 2' }],
      '图层'
    );
    expect(nextName).toBe('图层 3');
  });
});
