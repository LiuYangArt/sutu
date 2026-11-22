import { describe, expect, it } from 'vitest';
import {
  mergePendingDirtyTilePayloads,
  mergePendingDirtyTiles,
} from '@/artboard/persistSettlement';

describe('persistSettlement pending .sutu tiles', () => {
  it('keeps tiles from earlier canvas returns until an explicit save', () => {
    const first = mergePendingDirtyTiles(undefined, { layer_bg: [{ x: 0, y: 0 }] });
    const second = mergePendingDirtyTiles(first, {
      layer_bg: [
        { x: 1, y: 1 },
        { x: 0, y: 0 },
      ],
      layer_2: [{ x: 2, y: 0 }],
    });

    expect(second).toEqual({
      layer_bg: [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
      layer_2: [{ x: 2, y: 0 }],
    });
  });

  it('keeps only the newest payload per layer tile', () => {
    const first = mergePendingDirtyTilePayloads(undefined, {
      layer_bg: [
        { x: 0, y: 0, rgbaBase64: 'old', rgbaCodec: 'raw_rgba' },
        { x: 1, y: 0, rgbaBase64: 'kept', rgbaCodec: 'raw_rgba' },
      ],
    });
    const second = mergePendingDirtyTilePayloads(first, {
      layer_bg: [{ x: 0, y: 0, rgbaBase64: 'new', rgbaCodec: 'raw_rgba' }],
    });

    expect(second.layer_bg).toEqual([
      { x: 0, y: 0, rgbaBase64: 'new', rgbaCodec: 'raw_rgba' },
      { x: 1, y: 0, rgbaBase64: 'kept', rgbaCodec: 'raw_rgba' },
    ]);
  });
});
