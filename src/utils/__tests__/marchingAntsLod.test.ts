import { describe, expect, it } from 'vitest';
import {
  generateMarchingAntsOutline,
  getMarchingAntsLod,
  MARCHING_ANTS_LOD_SPECS,
  selectMarchingAntsLodId,
  simplifyContourRdp,
  translateMarchingAntsOutline,
  type MarchingAntsOutline,
} from '../marchingAntsLod';
import {
  analyzeLayerAlphaMask,
  isMaskThresholdFilledRect,
  MARCHING_ANTS_ALPHA_THRESHOLD,
  traceBinaryMaskToPaths,
} from '../selectionAlgorithms';

function makeAlphaMask(
  width: number,
  height: number,
  alphaAt: (x: number, y: number) => number
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 200;
      data[index + 1] = 100;
      data[index + 2] = 50;
      data[index + 3] = alphaAt(x, y);
    }
  }
  return new ImageData(data, width, height);
}

function outlineFromMask(mask: ImageData): MarchingAntsOutline | null {
  const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
  if (!analysis.bounds) return null;
  return generateMarchingAntsOutline(analysis.threshold, mask.width, analysis.bounds);
}

/**
 * Deterministic complex fixture: dense mid-size islands with holes plus a
 * soft-alpha gradient, resembling textured brush coverage.
 */
export function makeComplexAlphaFixture(width: number, height: number): ImageData {
  return makeAlphaMask(width, height, (x, y) => {
    // Soft gradient background (below threshold, must stay in the real mask
    // but never in display contours).
    const gradient = Math.floor((x / Math.max(1, width - 1)) * 96);
    // Deterministic pseudo-random islands: 4px cells, ~55% filled.
    const cellX = Math.floor(x / 4);
    const cellY = Math.floor(y / 4);
    const hash = (cellX * 73856093) ^ (cellY * 19349663);
    const filled = Math.abs(hash) % 100 < 55;
    if (filled) {
      // Carve deterministic holes in every third cell.
      const hole = cellX % 3 === 0 && x % 4 === 1 && y % 4 === 1;
      return hole ? 0 : 255;
    }
    return gradient;
  });
}

describe('marchingAntsLod generation', () => {
  it('is deterministic for the same input', () => {
    const mask = makeComplexAlphaFixture(128, 128);
    const first = outlineFromMask(mask);
    const second = outlineFromMask(mask);
    // generationMs is runtime-dependent; everything else must match exactly.
    expect(JSON.stringify(first?.lods)).toBe(JSON.stringify(second?.lods));
    expect(first?.thresholdPixelCount).toBe(second?.thresholdPixelCount);
  });

  it('traces only alpha > 128 regions in display contours', () => {
    const mask = makeAlphaMask(8, 2, (x) => {
      if (x < 2) return MARCHING_ANTS_ALPHA_THRESHOLD; // 128: excluded from display
      if (x >= 4 && x < 6) return MARCHING_ANTS_ALPHA_THRESHOLD + 1; // 129: displayed
      return 0;
    });
    const outline = outlineFromMask(mask);
    expect(outline).not.toBeNull();
    const fine = outline ? getMarchingAntsLod(outline, 'fine') : null;
    expect(fine).not.toBeNull();
    const points = fine?.contours.flat() ?? [];
    expect(points.length).toBeGreaterThan(0);
    for (const point of points) {
      expect(point.x).toBeGreaterThanOrEqual(4);
      expect(point.x).toBeLessThan(6);
    }
  });

  it('keeps major outlines while dropping sub-pixel islands at coarse LOD', () => {
    const mask = makeAlphaMask(64, 64, (x, y) => {
      // One big 40x40 island plus a 2x2 speck.
      if (x >= 8 && x < 48 && y >= 8 && y < 48) return 255;
      if (x === 60 && y === 60) return 255;
      if (x === 61 && y === 60) return 255;
      if (x === 60 && y === 61) return 255;
      if (x === 61 && y === 61) return 255;
      return 0;
    });
    const outline = outlineFromMask(mask);
    expect(outline).not.toBeNull();
    const fine = outline ? getMarchingAntsLod(outline, 'fine') : null;
    const coarse = outline ? getMarchingAntsLod(outline, 'coarse') : null;
    expect(fine?.contourCount).toBeGreaterThanOrEqual(2);
    // Coarse LOD keeps the big island and may drop the speck.
    expect(coarse?.contourCount).toBeGreaterThanOrEqual(1);
    const coarseBounds = coarse?.contours.flat() ?? [];
    for (const point of coarseBounds) {
      expect(point.x).toBeGreaterThanOrEqual(4);
      expect(point.x).toBeLessThan(52);
    }
  });

  it('respects the point budget of every LOD tier on complex input', () => {
    const mask = makeComplexAlphaFixture(256, 256);
    const outline = outlineFromMask(mask);
    expect(outline).not.toBeNull();
    for (const spec of MARCHING_ANTS_LOD_SPECS) {
      const lod = outline ? getMarchingAntsLod(outline, spec.id) : null;
      expect(lod, `missing lod ${spec.id}`).not.toBeNull();
      expect(lod!.pointCount).toBeLessThanOrEqual(spec.pointBudget);
      expect(lod!.pointCount).toBe(lod!.contours.reduce((sum, c) => sum + c.length, 0));
    }
  });

  it('drops smallest contours when the budget is exceeded, keeping major outlines', () => {
    // 6x6 islands on a 10px period: all survive the tiny filter at step 2,
    // and a small custom budget forces the deterministic drop path.
    const mask = makeAlphaMask(100, 100, (x, y) => {
      const inCellX = x % 10 < 6;
      const inCellY = y % 10 < 6;
      return inCellX && inCellY ? 255 : 0;
    });
    const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
    expect(analysis.bounds).not.toBeNull();
    const specs = [{ id: 'fine' as const, baseStep: 2, baseTolerance: 1, pointBudget: 200 }];
    const outline = generateMarchingAntsOutline(
      analysis.threshold,
      mask.width,
      analysis.bounds!,
      specs
    );
    const lod = getMarchingAntsLod(outline, 'fine');
    expect(lod).not.toBeNull();
    expect(lod!.pointCount).toBeLessThanOrEqual(200);
    expect(lod!.pointCount).toBe(lod!.contours.reduce((sum, c) => sum + c.length, 0));
    expect(lod!.droppedContourCount).toBeGreaterThan(0);
    expect(lod!.contourCount).toBeGreaterThan(0);
    // Deterministic: same fixture, same dropped set.
    const again = generateMarchingAntsOutline(
      analysis.threshold,
      mask.width,
      analysis.bounds!,
      specs
    );
    const lodAgain = getMarchingAntsLod(again, 'fine');
    expect(lodAgain!.pointCount).toBe(lod!.pointCount);
    expect(lodAgain!.droppedContourCount).toBe(lod!.droppedContourCount);
    expect(JSON.stringify(lodAgain!.contours)).toBe(JSON.stringify(lod!.contours));
  });

  it('translates every contour without mutating the source outline', () => {
    const mask = makeAlphaMask(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? 255 : 0));
    const outline = outlineFromMask(mask);
    expect(outline).not.toBeNull();
    const moved = translateMarchingAntsOutline(outline!, 3, -2);
    expect(moved).not.toBe(outline);
    const originalFine = getMarchingAntsLod(outline!, 'fine')!;
    const movedFine = getMarchingAntsLod(moved, 'fine')!;
    expect(movedFine.contours).toHaveLength(originalFine.contours.length);
    for (let c = 0; c < originalFine.contours.length; c += 1) {
      for (let p = 0; p < originalFine.contours[c]!.length; p += 1) {
        expect(movedFine.contours[c]![p]!.x).toBeCloseTo(originalFine.contours[c]![p]!.x + 3, 6);
        expect(movedFine.contours[c]![p]!.y).toBeCloseTo(originalFine.contours[c]![p]!.y - 2, 6);
      }
    }
    // Source untouched
    expect(getMarchingAntsLod(outline!, 'fine')!.contours[0]![0]).toEqual(
      originalFine.contours[0]![0]
    );
    // Zero delta returns the same reference
    expect(translateMarchingAntsOutline(outline!, 0, 0)).toBe(outline);
  });
});

describe('simplifyContourRdp', () => {
  it('removes collinear points but keeps endpoints', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 3, y: 0 },
      { x: 3, y: 1 },
      { x: 3, y: 2 },
    ];
    const simplified = simplifyContourRdp(points, 0.1);
    expect(simplified.length).toBeLessThan(points.length);
    expect(simplified[0]).toEqual({ x: 0, y: 0 });
    expect(simplified[simplified.length - 1]).toEqual({ x: 3, y: 2 });
    expect(simplified).toContainEqual({ x: 3, y: 0 });
  });

  it('keeps points beyond tolerance', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 5, y: 4 },
      { x: 10, y: 0 },
    ];
    const simplified = simplifyContourRdp(points, 1);
    expect(simplified).toHaveLength(3);
  });
});

describe('selectMarchingAntsLodId', () => {
  it('picks fine at 1x, medium when zoomed out, coarse when far out', () => {
    expect(selectMarchingAntsLodId(1, null)).toBe('fine');
    expect(selectMarchingAntsLodId(0.4, null)).toBe('medium');
    expect(selectMarchingAntsLodId(0.1, null)).toBe('coarse');
  });

  it('holds the current tier inside the hysteresis band', () => {
    // fine holds until scale < 0.48 (0.6 * 0.8).
    expect(selectMarchingAntsLodId(0.55, 'fine')).toBe('fine');
    expect(selectMarchingAntsLodId(0.47, 'fine')).toBe('medium');
    // medium re-enters fine only at >= 0.72 (0.6 * 1.2).
    expect(selectMarchingAntsLodId(0.55, 'medium')).toBe('medium');
    expect(selectMarchingAntsLodId(0.61, 'medium')).toBe('medium');
    expect(selectMarchingAntsLodId(0.73, 'medium')).toBe('fine');
    // medium exits to coarse only below 0.20 (0.25 * 0.8).
    expect(selectMarchingAntsLodId(0.23, 'medium')).toBe('medium');
    expect(selectMarchingAntsLodId(0.19, 'medium')).toBe('coarse');
    // coarse re-enters medium at >= 0.30 (0.25 * 1.2).
    expect(selectMarchingAntsLodId(0.24, 'coarse')).toBe('coarse');
    expect(selectMarchingAntsLodId(0.31, 'coarse')).toBe('medium');
  });
});

describe('traceBinaryMaskToPaths budgets', () => {
  it('respects bounds so pixels outside the region are never traced', () => {
    const width = 8;
    const height = 8;
    const selected = new Uint8Array(width * height);
    // Island inside bounds at (1,1)-(2,2)
    const insidePixels: Array<[number, number]> = [
      [1, 1],
      [2, 1],
      [1, 2],
      [2, 2],
    ];
    for (const [x, y] of insidePixels) {
      selected[y * width + x] = 1;
    }
    // Island outside bounds at (5,5)-(6,6)
    const outsidePixels: Array<[number, number]> = [
      [5, 5],
      [6, 5],
      [5, 6],
      [6, 6],
    ];
    for (const [x, y] of outsidePixels) {
      selected[y * width + x] = 1;
    }
    const paths = traceBinaryMaskToPaths(selected, width, height, {
      bounds: { x: 0, y: 0, width: 4, height: 4 },
    });
    expect(paths.length).toBeGreaterThan(0);
    for (const point of paths.flat()) {
      expect(point.x).toBeLessThan(4);
      expect(point.y).toBeLessThan(4);
    }
  });

  it('fails fast with a diagnosable error when the iteration budget is hit', () => {
    const width = 16;
    const height = 16;
    const selected = new Uint8Array(width * height).fill(1);
    expect(() =>
      traceBinaryMaskToPaths(selected, width, height, { maxContourSteps: 4, maxTotalSteps: 4 })
    ).toThrow(/iteration budget/);
  });
});

describe('isMaskThresholdFilledRect', () => {
  it('detects a fully filled threshold rect', () => {
    const mask = makeAlphaMask(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? 255 : 0));
    expect(isMaskThresholdFilledRect(mask)).toBe(true);
  });

  it('accepts soft alpha outside the threshold rect', () => {
    // 129+ filled rect with a soft 64 halo: still a hard-rect profile.
    const mask = makeAlphaMask(10, 10, (x, y) => {
      if (x >= 3 && x < 7 && y >= 3 && y < 7) return 200;
      if (x >= 2 && x < 8 && y >= 2 && y < 8) return 64;
      return 0;
    });
    expect(isMaskThresholdFilledRect(mask)).toBe(true);
  });

  it('rejects rects with holes or irregular shapes', () => {
    const withHole = makeAlphaMask(8, 8, (x, y) => {
      if (x >= 2 && x < 6 && y >= 2 && y < 6) return x === 3 && y === 3 ? 0 : 255;
      return 0;
    });
    expect(isMaskThresholdFilledRect(withHole)).toBe(false);
    const lShape = makeAlphaMask(8, 8, (x, y) => {
      if (x >= 2 && x < 4 && y >= 2 && y < 6) return 255;
      if (x >= 4 && x < 6 && y >= 4 && y < 6) return 255;
      return 0;
    });
    expect(isMaskThresholdFilledRect(lShape)).toBe(false);
    const empty = makeAlphaMask(4, 4, () => 0);
    expect(isMaskThresholdFilledRect(empty)).toBe(false);
  });
});
