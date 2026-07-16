import { describe, expect, it } from 'vitest';
import { featherSelectionMask, getSelectionFeatherSupportPadding } from '../selectionFeather';

function createSquareMask(
  width: number,
  height: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
  alpha = 255
): ImageData {
  const mask = new ImageData(width, height);
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const index = (y * width + x) * 4;
      mask.data[index] = 255;
      mask.data[index + 1] = 255;
      mask.data[index + 2] = 255;
      mask.data[index + 3] = alpha;
    }
  }
  return mask;
}

describe('selection feather alpha ROI', () => {
  it('keeps radius zero pixel-identical', () => {
    const source = createSquareMask(16, 16, 4, 4, 12, 12);
    const result = featherSelectionMask(source, { x: 4, y: 4, width: 8, height: 8 }, 0);

    expect(result.data).toEqual(source.data);
  });

  it('creates a monotonic transition while preserving the center', () => {
    const source = createSquareMask(33, 33, 10, 10, 23, 23);
    const result = featherSelectionMask(source, { x: 10, y: 10, width: 13, height: 13 }, 5);
    const alphaAt = (x: number, y: number) => result.data[(y * result.width + x) * 4 + 3] ?? 0;

    expect(alphaAt(16, 16)).toBeGreaterThan(240);
    expect(alphaAt(9, 16)).toBeGreaterThan(alphaAt(7, 16));
    expect(alphaAt(7, 16)).toBeGreaterThan(alphaAt(4, 16));
    expect(alphaAt(0, 16)).toBe(0);
  });

  it('widens the transition after a second feather operation', () => {
    const source = createSquareMask(65, 65, 24, 24, 41, 41);
    const once = featherSelectionMask(source, { x: 24, y: 24, width: 17, height: 17 }, 5);
    const twice = featherSelectionMask(once, { x: 15, y: 15, width: 35, height: 35 }, 5);
    const alphaAt = (mask: ImageData, x: number, y: number) =>
      mask.data[(y * mask.width + x) * 4 + 3] ?? 0;

    expect(alphaAt(twice, 17, 32)).toBeGreaterThan(alphaAt(once, 17, 32));
  });

  it('uses bounded support padding for large radii', () => {
    expect(getSelectionFeatherSupportPadding(0)).toBe(0);
    expect(getSelectionFeatherSupportPadding(10)).toBeGreaterThanOrEqual(10);
    expect(getSelectionFeatherSupportPadding(100)).toBeLessThan(400);
  });
});
