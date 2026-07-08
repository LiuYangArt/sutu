import { describe, expect, it } from 'vitest';
import type { Rect } from '@/utils/strokeBuffer';
import {
  accumulatePixel,
  averageMappedPixels,
  buildReadbackLayout,
  computeSampleRect,
  type PickColorAccumulator,
  type PickReadbackLayoutSource,
  type PickReadbackPlan,
} from './gpuPickSampling';

const baseParams = {
  layers: [],
  activeLayerId: null,
};

function makeLayoutSource(
  width: number,
  height: number,
  tileSize: number
): PickReadbackLayoutSource {
  return {
    layerStore: {
      getTileRect: (coord) => {
        const originX = coord.x * tileSize;
        const originY = coord.y * tileSize;
        return {
          originX,
          originY,
          width: Math.min(tileSize, Math.max(0, width - originX)),
          height: Math.min(tileSize, Math.max(0, height - originY)),
        };
      },
    },
    getTilesForRect: (rect: Rect) => {
      const tiles = [];
      const left = Math.max(0, Math.floor(rect.left / tileSize));
      const top = Math.max(0, Math.floor(rect.top / tileSize));
      const right = Math.min(Math.ceil(rect.right / tileSize), Math.ceil(width / tileSize));
      const bottom = Math.min(Math.ceil(rect.bottom / tileSize), Math.ceil(height / tileSize));
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          tiles.push({ x, y });
        }
      }
      return tiles;
    },
  };
}

function makePlan(overrides: Partial<PickReadbackPlan>): PickReadbackPlan {
  return {
    coord: { x: 0, y: 0 },
    tileRect: { originX: 0, originY: 0, width: 4, height: 4 },
    localX: 0,
    localY: 0,
    copyWidth: 1,
    copyHeight: 1,
    bytesPerRow: 256,
    bufferOffset: 0,
    ...overrides,
  };
}

describe('gpuPickSampling pure logic', () => {
  describe('computeSampleRect', () => {
    it('centers and clamps sample rects at canvas edges', () => {
      expect(computeSampleRect(10, 8, { ...baseParams, x: 5, y: 4, sampleSize: 3 })).toEqual({
        left: 4,
        top: 3,
        right: 7,
        bottom: 6,
      });
      expect(computeSampleRect(10, 8, { ...baseParams, x: 0, y: 0, sampleSize: 5 })).toEqual({
        left: 0,
        top: 0,
        right: 3,
        bottom: 3,
      });
      expect(computeSampleRect(10, 8, { ...baseParams, x: 9, y: 7, sampleSize: 5 })).toEqual({
        left: 7,
        top: 5,
        right: 10,
        bottom: 8,
      });
    });

    it('returns null for unsupported sample sizes and out-of-bounds positions', () => {
      expect(computeSampleRect(10, 8, { ...baseParams, x: 5, y: 4, sampleSize: 2 })).toBeNull();
      expect(computeSampleRect(10, 8, { ...baseParams, x: -1, y: 0, sampleSize: 1 })).toBeNull();
      expect(computeSampleRect(10, 8, { ...baseParams, x: 10, y: 0, sampleSize: 1 })).toBeNull();
      expect(computeSampleRect(10, 8, { ...baseParams, x: 0, y: 8, sampleSize: 1 })).toBeNull();
      expect(computeSampleRect(0, 8, { ...baseParams, x: 0, y: 0, sampleSize: 1 })).toBeNull();
    });
  });

  describe('buildReadbackLayout', () => {
    it('splits cross-tile sample rects and 256-aligns rows and offsets', () => {
      const layout = buildReadbackLayout(makeLayoutSource(8, 8, 4), {
        left: 3,
        top: 3,
        right: 6,
        bottom: 6,
      });

      expect(layout.totalBytes % 256).toBe(0);
      expect(layout.plans).toHaveLength(4);
      expect(
        layout.plans.map((plan) => ({
          coord: plan.coord,
          localX: plan.localX,
          localY: plan.localY,
          copyWidth: plan.copyWidth,
          copyHeight: plan.copyHeight,
          bytesPerRow: plan.bytesPerRow,
          bufferOffset: plan.bufferOffset,
        }))
      ).toEqual([
        {
          coord: { x: 0, y: 0 },
          localX: 3,
          localY: 3,
          copyWidth: 1,
          copyHeight: 1,
          bytesPerRow: 256,
          bufferOffset: 0,
        },
        {
          coord: { x: 1, y: 0 },
          localX: 0,
          localY: 3,
          copyWidth: 2,
          copyHeight: 1,
          bytesPerRow: 256,
          bufferOffset: 256,
        },
        {
          coord: { x: 0, y: 1 },
          localX: 3,
          localY: 0,
          copyWidth: 1,
          copyHeight: 2,
          bytesPerRow: 256,
          bufferOffset: 512,
        },
        {
          coord: { x: 1, y: 1 },
          localX: 0,
          localY: 0,
          copyWidth: 2,
          copyHeight: 2,
          bytesPerRow: 256,
          bufferOffset: 1024,
        },
      ]);
    });
  });

  describe('averageMappedPixels', () => {
    it('matches alpha-weighted CPU sampling semantics and skips transparent pixels', () => {
      const mapped = new Uint8Array(256);
      mapped.set([10, 20, 30, 255], 0);
      mapped.set([200, 0, 0, 0], 4);
      mapped.set([110, 120, 130, 128], 8);

      expect(
        averageMappedPixels(mapped, [makePlan({ copyWidth: 3 })], {
          channelOrder: 'rgba',
          alphaMode: 'straight',
        })
      ).toEqual({
        r: Math.round((10 * 255 + 110 * 128) / (255 + 128)),
        g: Math.round((20 * 255 + 120 * 128) / (255 + 128)),
        b: Math.round((30 * 255 + 130 * 128) / (255 + 128)),
      });
    });

    it('returns null when every sampled pixel is transparent', () => {
      const mapped = new Uint8Array(256);
      mapped.set([255, 0, 0, 0], 0);

      expect(
        averageMappedPixels(mapped, [makePlan({ copyWidth: 1 })], {
          channelOrder: 'rgba',
          alphaMode: 'straight',
        })
      ).toBeNull();
    });

    it('reads bgra pixels by swapping red and blue channels', () => {
      const mapped = new Uint8Array(256);
      mapped.set([7, 20, 90, 255], 0);

      expect(
        averageMappedPixels(mapped, [makePlan({ copyWidth: 1 })], {
          channelOrder: 'bgra',
          alphaMode: 'straight',
        })
      ).toEqual({ r: 90, g: 20, b: 7 });
    });

    it('un-premultiplies channels before averaging premultiplied pixels', () => {
      const mapped = new Uint8Array(256);
      mapped.set([50, 25, 10, 128], 0);

      expect(
        averageMappedPixels(mapped, [makePlan({ copyWidth: 1 })], {
          channelOrder: 'rgba',
          alphaMode: 'premultiplied',
        })
      ).toEqual({
        r: Math.round(50 * (255 / 128)),
        g: Math.round(25 * (255 / 128)),
        b: Math.round(10 * (255 / 128)),
      });
    });

    it('accumulates one pixel with the same alpha weighting used by averaging', () => {
      const accumulator: PickColorAccumulator = { red: 0, green: 0, blue: 0, alphaWeight: 0 };
      const mapped = new Uint8Array([20, 40, 60, 128]);

      accumulatePixel(accumulator, mapped, 0, {
        channelOrder: 'rgba',
        alphaMode: 'straight',
      });

      expect(accumulator).toEqual({
        red: 20 * 128,
        green: 40 * 128,
        blue: 60 * 128,
        alphaWeight: 128,
      });
    });
  });
});
