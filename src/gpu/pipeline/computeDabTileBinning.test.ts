import { describe, expect, it } from 'vitest';
import {
  buildComputeDispatchChunks,
  buildDabTileBins,
  COMPUTE_DAB_TILE_SIZE,
  computeParametricDabTightAabb,
  computeTextureDabTightAabb,
  shouldEnableComputeTileBinning,
} from './computeDabTileBinning';
import {
  packTextureDabDataInto,
  TEXTURE_DAB_DATA_FLOATS,
  TEXTURE_DAB_DATA_SIZE,
} from './textureDabPacker';
import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '../types';
import computeBrushWgsl from '../shaders/computeBrush.wgsl?raw';
import computeTextureBrushWgsl from '../shaders/computeTextureBrush.wgsl?raw';

function makeParametricDab(overrides: Partial<DabInstanceData> = {}): DabInstanceData {
  return {
    x: 100,
    y: 100,
    size: 50,
    hardness: 1.0,
    r: 1,
    g: 0,
    b: 0,
    dabOpacity: 1,
    flow: 1,
    roundness: 1,
    angleCos: 1,
    angleSin: 0,
    ...overrides,
  };
}

function makeTextureDab(overrides: Partial<TextureDabInstanceData> = {}): TextureDabInstanceData {
  return {
    x: 100,
    y: 100,
    size: 200,
    roundness: 1,
    angle: 0,
    r: 1,
    g: 0,
    b: 0,
    dabOpacity: 1,
    flow: 1,
    texWidth: 256,
    texHeight: 256,
    ...overrides,
  };
}

describe('computeDabTileBinning & textureDabPacker (Phase 5.1 + 5.2)', () => {
  it('enables binning only when bboxPixels > 256*256 and dabs.length > 8', () => {
    expect(shouldEnableComputeTileBinning({ x: 0, y: 0, width: 256, height: 256 }, 16)).toBe(false);
    expect(shouldEnableComputeTileBinning({ x: 0, y: 0, width: 512, height: 512 }, 8)).toBe(false);
    expect(shouldEnableComputeTileBinning({ x: 0, y: 0, width: 512, height: 512 }, 9)).toBe(true);
  });

  it('aligns dispatch chunks to exact multiples of 128px so 8x8 workgroups never straddle bins', () => {
    const bbox: BoundingBox = { x: 137, y: 211, width: 3200, height: 2900 };
    const chunks = buildComputeDispatchChunks(bbox);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect((chunk.x - bbox.x) % COMPUTE_DAB_TILE_SIZE).toBe(0);
      expect((chunk.y - bbox.y) % COMPUTE_DAB_TILE_SIZE).toBe(0);
    }
  });

  it('computes tight rotated ellipse AABB for parametric dabs (much tighter than circumscribed circle)', () => {
    // Flat horizontal ellipse: radius=200 (hard -> eff=220), roundness=0.15 -> hh=33
    const flatHoriz = makeParametricDab({
      x: 1000,
      y: 1000,
      size: 200,
      hardness: 1.0,
      roundness: 0.15,
      angleCos: 1,
      angleSin: 0,
    });
    const aabbH = computeParametricDabTightAabb(flatHoriz);
    expect(aabbH.maxX - aabbH.minX).toBeCloseTo((220 + 2) * 2, 3);
    expect(aabbH.maxY - aabbH.minY).toBeCloseTo((33 + 2) * 2, 3);

    // Rotated 90 deg: X and Y extents swap cleanly
    const flatVert = makeParametricDab({
      x: 1000,
      y: 1000,
      size: 200,
      hardness: 1.0,
      roundness: 0.15,
      angleCos: 0,
      angleSin: 1,
    });
    const aabbV = computeParametricDabTightAabb(flatVert);
    expect(aabbV.maxX - aabbV.minX).toBeCloseTo((33 + 2) * 2, 3);
    expect(aabbV.maxY - aabbV.minY).toBeCloseTo((220 + 2) * 2, 3);
  });

  it('computes conservative rotated rectangle AABB for texture dabs (never clips 45-deg square corners)', () => {
    // 200x200 square tip rotated 45 deg: corner reaches 100*sqrt(2) = 141.421px
    const rot45 = makeTextureDab({
      x: 500,
      y: 500,
      size: 200,
      roundness: 1,
      angle: Math.PI / 4,
      texWidth: 256,
      texHeight: 256,
    });
    const aabb45 = computeTextureDabTightAabb(rot45);
    expect(aabb45.maxX - 500).toBeGreaterThanOrEqual(100 * Math.SQRT2);
    expect(aabb45.maxY - 500).toBeGreaterThanOrEqual(100 * Math.SQRT2);

    // 0-deg flat tip (roundness = 0.15): tight Y height = 15px (+2 pad), NOT diagonal 101px
    const flat0 = makeTextureDab({
      x: 500,
      y: 500,
      size: 200,
      roundness: 0.15,
      angle: 0,
      texWidth: 256,
      texHeight: 256,
    });
    const aabbFlat = computeTextureDabTightAabb(flat0);
    expect(aabbFlat.maxY - 500).toBeCloseTo(15 + 2, 3);
    expect(aabbFlat.maxX - 500).toBeCloseTo(100 + 2, 3);
  });

  it('preserves strict ascending chronological dab index order in every tile', () => {
    const bbox: BoundingBox = { x: 0, y: 0, width: 1024, height: 1024 };
    const dabs: DabInstanceData[] = Array.from({ length: 24 }, (_, i) =>
      makeParametricDab({
        x: 64 + i * 36,
        y: 64 + i * 36,
        size: 160,
        hardness: 0.5,
      })
    );
    const bounds = dabs.map(computeParametricDabTightAabb);
    const result = buildDabTileBins(bbox, bounds);

    expect(result.gridCols).toBe(8);
    expect(result.gridRows).toBe(8);
    expect(result.emptyTileCount).toBeGreaterThan(0);

    for (let t = 0; t < result.tileCount; t += 1) {
      const offset = result.tileMeta[t * 2]!;
      const count = result.tileMeta[t * 2 + 1]!;
      for (let k = 1; k < count; k += 1) {
        expect(result.tileDabIndices[offset + k]!).toBeGreaterThan(
          result.tileDabIndices[offset + k - 1]!
        );
      }
    }
  });

  it('preserves accumTex background pixels in empty count==0 tiles during Phase 2.2 scratch copy-back', () => {
    // Two clusters at opposite diagonal corners: (100, 100) and (900, 900).
    // Off-diagonal corners (top-right and bottom-left) have count === 0 tiles.
    const width = 1024;
    const height = 1024;
    const bbox: BoundingBox = { x: 0, y: 0, width, height };
    const dabs: DabInstanceData[] = [];
    for (let i = 0; i < 6; i += 1) {
      dabs.push(makeParametricDab({ x: 80 + i * 8, y: 80 + i * 8, size: 40, hardness: 1 }));
    }
    for (let i = 0; i < 6; i += 1) {
      dabs.push(makeParametricDab({ x: 880 + i * 8, y: 880 + i * 8, size: 40, hardness: 1 }));
    }
    const bins = buildDabTileBins(bbox, dabs.map(computeParametricDabTightAabb));

    // Verify top-right corner tile (col=7, row=0) and bottom-left corner tile (col=0, row=7) are empty
    const topRightTile = 0 * bins.gridCols + 7;
    const bottomLeftTile = 7 * bins.gridCols + 0;
    expect(bins.tileMeta[topRightTile * 2 + 1]).toBe(0);
    expect(bins.tileMeta[bottomLeftTile * 2 + 1]).toBe(0);

    // Verify both WGSL shaders explicitly implement the empty-tile input_tex -> output_tex passthrough
    for (const wgsl of [computeBrushWgsl, computeTextureBrushWgsl]) {
      expect(wgsl).toContain('shared_dab_count == 0u && uniforms.dab_count > 0u');
      expect(wgsl).toMatch(
        /if\s*\(shared_dab_count == 0u && uniforms\.dab_count > 0u\)\s*\{\s*textureStore\(output_tex,\s*pixel_coord,\s*color\);\s*return;\s*\}/
      );
    }

    // Simulate Phase 2.2 accumTex (source) + stale garbage scratchWorkTex (dest) + compute + copyDestToSource
    const sampleCoords = [
      { x: 960, y: 32, tile: topRightTile },
      { x: 32, y: 960, tile: bottomLeftTile },
      { x: 96, y: 96, tile: 0 },
    ];
    const accumTex = new Map<string, number>([
      ['960,32', 0.42],
      ['32,960', 0.77],
      ['96,96', 0.1],
    ]);
    // Stale garbage sitting in scratchWorkTex from an earlier stroke
    const scratchWorkTex = new Map<string, number>([
      ['960,32', 0.99],
      ['32,960', 0.88],
      ['96,96', 0.55],
    ]);

    for (const { x, y, tile } of sampleCoords) {
      const key = `${x},${y}`;
      const count = bins.tileMeta[tile * 2 + 1]!;
      const inputPixel = accumTex.get(key)!;
      if (count === 0) {
        // Shader empty-tile passthrough writes inputPixel to output_tex before returning
        scratchWorkTex.set(key, inputPixel);
      } else {
        // Non-empty tile blends dab(s)
        scratchWorkTex.set(key, 1.0);
      }
    }

    // Phase 2.2 copyDestToSourceTexelRect copies entire batchBbox from scratchWorkTex -> accumTex
    for (const { x, y } of sampleCoords) {
      const key = `${x},${y}`;
      accumTex.set(key, scratchWorkTex.get(key)!);
    }

    // Empty off-diagonal corner pixels MUST retain exact original accumTex values (0 contamination!)
    expect(accumTex.get('960,32')).toBe(0.42);
    expect(accumTex.get('32,960')).toBe(0.77);
    expect(accumTex.get('96,96')).toBe(1.0);
  });

  it('packs TextureDabData into 64-byte (16-float) layout with precomputed trig and reciprocals', () => {
    expect(TEXTURE_DAB_DATA_FLOATS).toBe(16);
    expect(TEXTURE_DAB_DATA_SIZE).toBe(64);

    const angle = Math.PI / 3;
    const dab = makeTextureDab({
      x: 120,
      y: 240,
      size: 400,
      roundness: 0.25,
      angle,
      r: 0.2,
      g: 0.4,
      b: 0.6,
      dabOpacity: 0.8,
      flow: 0.5,
      texWidth: 400,
      texHeight: 200,
    });
    const out = new Float32Array(TEXTURE_DAB_DATA_FLOATS);
    packTextureDabDataInto([dab], out, 0);

    // texAspect = 2.0 -> baseHalfW = 200, baseHalfH = 100 -> halfHeight = 100 * 0.25 = 25
    expect(out[0]).toBeCloseTo(120, 6);
    expect(out[1]).toBeCloseTo(240, 6);
    expect(out[2]).toBeCloseTo(400, 6);
    expect(out[3]).toBeCloseTo(0.25, 6);
    expect(out[4]).toBeCloseTo(Math.cos(-angle), 6);
    expect(out[5]).toBeCloseTo(Math.sin(-angle), 6);
    expect(out[11]).toBeCloseTo(200, 6);
    expect(out[12]).toBeCloseTo(25, 6);
    expect(out[13]).toBeCloseTo(1 / 200, 6);
    expect(out[14]).toBeCloseTo(1 / 25, 6);
    expect(out[15]).toBeCloseTo(Math.hypot(200, 25), 5);
  });
});
