import { describe, expect, it, vi } from 'vitest';
import { PingPongBuffer } from '../resources/PingPongBuffer';
import { SparseScratchPlane, SparseScratchTilePool } from '../resources/SparseScratchPool';
import type { DualBlendSparseTileItem } from '../pipeline/ComputeDualBlendPipeline';
import type { WetEdgeSparseTileItem } from '../pipeline/ComputeWetEdgePipeline';
import type { SparseTileComputeDispatchItem } from '../pipeline/computeBrushUniforms';
import type { BoundingBox } from '../types';
import { flushStrokeAccumulatorPrimaryBatch } from './primaryFlush';
import {
  buildSparseAccumulationItems,
  buildSparseDualBlendItems,
  buildTextureDabTightAabbs,
} from './sparseTileDispatch';
import {
  applyStrokeAccumulatorDualBlend,
  flushStrokeAccumulatorSecondaryBatches,
} from './dualPost';
import { padAndClampLogicalRect, unionLogicalRects } from './batchWriteback';
import type { Rect } from '@/utils/strokeBuffer';

vi.stubGlobal('GPUTextureUsage', {
  RENDER_ATTACHMENT: 1,
  TEXTURE_BINDING: 2,
  STORAGE_BINDING: 4,
  COPY_SRC: 8,
  COPY_DST: 16,
});

function createFakeDeviceForScissorClear() {
  const renderPassDescriptors: GPURenderPassDescriptor[] = [];
  const scissorCalls: Array<[number, number, number, number]> = [];
  const drawCalls: Array<[number, number, number, number]> = [];
  const copyTextureCalls: Array<{
    srcTex: GPUTexture;
    dstTex: GPUTexture;
    srcOrigin: { x: number; y: number };
    dstOrigin: { x: number; y: number };
    size: [number, number];
  }> = [];

  const device = {
    createTexture: vi.fn((desc: { label?: string }) => ({
      label: desc.label ?? 'tex',
      createView: vi.fn(() => ({}) as GPUTextureView),
      destroy: vi.fn(),
    })),
    createShaderModule: vi.fn(() => ({}) as GPUShaderModule),
    createRenderPipeline: vi.fn(() => ({}) as GPURenderPipeline),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn((desc: GPURenderPassDescriptor) => {
        renderPassDescriptors.push(desc);
        return {
          setPipeline: vi.fn(),
          setScissorRect: vi.fn((x: number, y: number, w: number, h: number) => {
            scissorCalls.push([x, y, w, h]);
          }),
          draw: vi.fn((v: number, i: number, fv: number, fi: number) => {
            drawCalls.push([v, i, fv, fi]);
          }),
          end: vi.fn(),
        };
      }),
      copyTextureToTexture: vi.fn(
        (
          src: { texture: GPUTexture; origin?: { x: number; y: number } },
          dst: { texture: GPUTexture; origin?: { x: number; y: number } },
          size: [number, number]
        ) => {
          copyTextureCalls.push({
            srcTex: src.texture,
            dstTex: dst.texture,
            srcOrigin: src.origin ?? { x: 0, y: 0 },
            dstOrigin: dst.origin ?? { x: 0, y: 0 },
            size,
          });
        }
      ),
      finish: vi.fn(() => ({}) as GPUCommandBuffer),
    })),
    queue: {
      writeTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;

  return { device, renderPassDescriptors, scissorCalls, drawCalls, copyTextureCalls };
}

describe('Phase 2.2 local batch writeback, scissor clear, and incremental post-process', () => {
  it('PingPongBuffer.clearRect strictly uses loadOp:load + setScissorRect + quad (never loadOp:clear)', () => {
    const { device, renderPassDescriptors, scissorCalls, drawCalls } =
      createFakeDeviceForScissorClear();
    const buffer = new PingPongBuffer(device, 6000, 6000, 1.0);
    const encoder = device.createCommandEncoder();

    const cleared = buffer.clearRect(
      encoder,
      { left: 120, top: 240, right: 320, bottom: 440 },
      { padTexels: 8 }
    );

    expect(cleared).toBe(true);
    expect(renderPassDescriptors.length).toBe(2);
    for (const desc of renderPassDescriptors) {
      const attachments = Array.from(desc.colorAttachments);
      expect(attachments[0]?.loadOp).toBe('load');
      expect(attachments[0]?.storeOp).toBe('store');
    }
    expect(scissorCalls).toEqual([
      [112, 232, 216, 216],
      [112, 232, 216, 216],
    ]);
    expect(drawCalls).toEqual([
      [3, 1, 0, 0],
      [3, 1, 0, 0],
    ]);
  });

  it('PingPongBuffer.copyDestToSourceTexelRect copies only batchBbox from dest back to source without swapping', () => {
    const { device, copyTextureCalls } = createFakeDeviceForScissorClear();
    const buffer = new PingPongBuffer(device, 6000, 6000, 1.0);
    const initialSource = buffer.source;
    const initialDest = buffer.dest;
    const encoder = device.createCommandEncoder();

    const copiedPixels = buffer.copyDestToSourceTexelRect(encoder, {
      x: 500,
      y: 600,
      width: 120,
      height: 140,
    });

    expect(copiedPixels).toBe(120 * 140);
    expect(buffer.source).toBe(initialSource);
    expect(buffer.dest).toBe(initialDest);
    expect(copyTextureCalls).toHaveLength(1);
    expect(copyTextureCalls[0]).toEqual({
      srcTex: initialDest,
      dstTex: initialSource,
      srcOrigin: { x: 500, y: 600 },
      dstOrigin: { x: 500, y: 600 },
      size: [120, 140],
    });
  });

  it('keeps all four rotated tips while skipping empty corners and only copying revisited tiles', () => {
    const { device } = createFakeDeviceForScissorClear();
    const pool = new SparseScratchTilePool(device);
    const plane = new SparseScratchPlane(pool, 10000, 10000);
    const dab = {
      x: 5000,
      y: 5000,
      size: 5000,
      roundness: 1,
      angle: Math.PI / 4,
      r: 1,
      g: 0,
      b: 0,
      dabOpacity: 1,
      flow: 1,
      texWidth: 128,
      texHeight: 128,
    };
    const dispatch = () =>
      buildSparseAccumulationItems({
        encoder: device.createCommandEncoder(),
        plane,
        workTile: pool.workTile,
        zeroTile: pool.zeroTile,
        bbox: { x: 1460, y: 1460, width: 7080, height: 7080 },
        dabBounds: buildTextureDabTightAabbs([dab]),
      });
    const first = dispatch();
    expect(first.length).toBeLessThanOrEqual(128);
    expect(
      first.every((item) => !item.copyBackToInput && item.inputTexture === pool.zeroTile.texture)
    ).toBe(true);
    for (const [x, y] of [
      [1465, 5000],
      [8534, 5000],
      [5000, 1465],
      [5000, 8534],
    ] as const) {
      expect(plane.getTile(x >> 9, y >> 9)).not.toBeNull();
    }
    expect(plane.getTile(3, 3)).toBeNull();
    const second = dispatch();
    expect(second).toHaveLength(first.length);
    expect(
      second.every(
        (item, i) => item.copyBackToInput && item.inputTexture === first[i]!.outputTexture
      )
    ).toBe(true);
  });

  it('skips untouched mask tiles only until a later secondary pass reaches them', () => {
    const { device } = createFakeDeviceForScissorClear();
    const pool = new SparseScratchTilePool(device);
    const primaryPlane = new SparseScratchPlane(pool, 1536, 512);
    const dualMaskPlane = new SparseScratchPlane(pool, 1536, 512);
    const outputPlane = new SparseScratchPlane(pool, 1536, 512);
    const encoder = device.createCommandEncoder();
    for (let sx = 0; sx < 3; sx++) primaryPlane.getOrAllocateTile(sx, 0, encoder);
    dualMaskPlane.getOrAllocateTile(1, 0, encoder);
    const blend = (skipUnmasked: boolean) =>
      buildSparseDualBlendItems({
        encoder,
        primaryPlane,
        dualMaskPlane,
        outputPlane,
        zeroTile: pool.zeroTile,
        skipUnmasked,
        bbox: { x: 0, y: 0, width: 1536, height: 512 },
      });
    expect(blend(true).map((item) => item.texOriginX)).toEqual([512]);
    dualMaskPlane.getOrAllocateTile(2, 0, encoder);
    expect(blend(true).map((item) => item.texOriginX)).toEqual([512, 1024]);
    expect(blend(false)).toHaveLength(3);
    expect(blend(true)[0]!.dualMaskTexture).toBe(pool.zeroTile.texture);
  });

  it('primary and secondary flushes write directly on first touch and narrow post-process to incrementalRect', () => {
    const { device } = createFakeDeviceForScissorClear();
    const scratchPool = new SparseScratchTilePool(device);
    const primaryScratch = new SparseScratchPlane(scratchPool, 6000, 6000);
    const displayScratch = new SparseScratchPlane(scratchPool, 6000, 6000);
    const dualMaskScratch = new SparseScratchPlane(scratchPool, 6000, 6000);
    const dualBlendScratch = new SparseScratchPlane(scratchPool, 6000, 6000);

    const primaryItemsCaptured: SparseTileComputeDispatchItem[] = [];
    const dualItemsCaptured: SparseTileComputeDispatchItem[] = [];
    const wetEdgeDispatch = vi.fn();
    const dualBlendDispatch = vi.fn();
    const patternPass = vi.fn((_enc, input) => input);

    const host = {
      width: 6000,
      height: 6000,
      dirtyRect: { left: 100, top: 100, right: 4800, bottom: 4800 },
      dualDirtyRect: { left: 100, top: 100, right: 4800, bottom: 4800 },
      currentRenderScale: 1,
      currentSurfaceMode: 'plane' as const,
      currentSkysphereProjection: null,
      lastPrimaryBatchRect: null as Rect | null,
      lastPrimaryBatchLabel: null as string | null,
      lastDualBatchRect: null as Rect | null,
      lastDualBatchLabel: null as string | null,
      pendingDualBlendRect: null as Rect | null,
      fullPostProcessDirty: false,
      dualBrushMode: 'multiply' as const,
      dualMaskActive: true,
      dualPostPending: false,
      wetEdgeEnabled: true,
      wetEdgeStrength: 0.5,
      wetEdgeHardness: 0.5,
      strokeMode: 'parametric' as const,
      fallbackRequest: null,
      dualMaskCopyCount: 0,
      dualMaskCopyPixels: 0,
      diagDualMaskCopyCount: 0,
      diagDualMaskCopyPixels: 0,
      device,
      instanceBuffer: {
        count: 1,
        getDabsData: vi.fn(() => [
          {
            x: 2000,
            y: 2000,
            size: 20,
            hardness: 1,
            r: 1,
            g: 0,
            b: 0,
            dabOpacity: 1,
            flow: 1,
            roundness: 1,
            angleCos: 1,
            angleSin: 0,
          },
        ]),
        getBoundingBox: vi.fn(() => ({ x: 1976, y: 1976, width: 48, height: 48 })),
        flush: vi.fn(),
      },
      textureInstanceBuffer: {
        count: 0,
        getDabsData: vi.fn(() => []),
        flush: vi.fn(),
        clear: vi.fn(),
      },
      secondaryInstanceBuffer: {
        count: 1,
        getDabsData: vi.fn(() => [
          {
            x: 2020,
            y: 2010,
            size: 16,
            hardness: 1,
            r: 1,
            g: 1,
            b: 1,
            dabOpacity: 1,
            flow: 1,
            roundness: 1,
            angleCos: 1,
            angleSin: 0,
          },
        ]),
        clear: vi.fn(),
      },
      secondaryTextureInstanceBuffer: { count: 0, getDabsData: vi.fn(() => []), clear: vi.fn() },
      textureAtlas: { getCurrentTexture: vi.fn(() => null) },
      dualTextureAtlas: { getCurrentTexture: vi.fn(() => null) },
      patternCache: { getTexture: vi.fn(() => null) },
      currentPatternSettings: null,
      noiseTexture: {} as GPUTexture,
      currentNoiseEnabled: false,
      currentNoiseSize: 80,
      currentNoiseSizeJitter: 0,
      currentNoiseDensityJitter: 0,
      scratchPool,
      primaryScratch,
      displayScratch,
      dualMaskScratch,
      dualBlendScratch,
      computeBrushPipeline: {
        dispatchSparseTiles: vi.fn(
          (
            _enc: GPUCommandEncoder,
            _dabs: unknown,
            resolveTiles: (
              bbox: BoundingBox,
              binning: {
                enabled: boolean;
                binOriginX: number;
                binOriginY: number;
                gridCols: number;
                gridRows: number;
                buffersRecreated: boolean;
              }
            ) => readonly SparseTileComputeDispatchItem[]
          ) => {
            const items = resolveTiles(
              { x: 1974, y: 1974, width: 52, height: 52 },
              {
                enabled: false,
                binOriginX: 1974,
                binOriginY: 1974,
                gridCols: 1,
                gridRows: 1,
                buffersRecreated: false,
              }
            );
            primaryItemsCaptured.push(...items);
            return true;
          }
        ),
        dispatchProjectiveSparseTiles: vi.fn(() => true),
      },
      computeTextureBrushPipeline: {
        dispatchSparseTiles: vi.fn(() => true),
        dispatchProjectiveSparseTiles: vi.fn(() => true),
      },
      computeDualMaskPipeline: {
        dispatchSparseTiles: vi.fn(
          (
            _enc: GPUCommandEncoder,
            _dabs: unknown,
            resolveTiles: (bbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
          ) => {
            const items = resolveTiles({ x: 1998, y: 1988, width: 44, height: 44 });
            dualItemsCaptured.push(...items);
            return true;
          }
        ),
        dispatchProjectiveSparseTiles: vi.fn(() => true),
      },
      computeDualTextureMaskPipeline: {
        dispatchSparseTiles: vi.fn(() => true),
        dispatchProjectiveSparseTiles: vi.fn(() => true),
      },
      computeDualBlendPipeline: { dispatchTiles: dualBlendDispatch },
      wetEdgePipeline: { dispatchTiles: wetEdgeDispatch },
      shouldUseStrokeLevelPatternPass: vi.fn(() => false),
      applyWetEdgeToDisplay: vi.fn(),
      submitEncoder: vi.fn(),
      submitStrokeLevelPostProcess: vi.fn(() => true),
      requestPreviewUpdate: vi.fn(),
      addPendingPreviewRect: vi.fn(),
      pushDiagnosticEvent: vi.fn(),
      shouldLogUploadDebug: vi.fn(() => false),
      requestCpuFallback: vi.fn(),
      hasDirtyRect: (r: Rect) => r.right > r.left && r.bottom > r.top,
      getCombinedDirtyRect: () => host.dirtyRect,
      applyStrokeLevelPatternPass: patternPass,
      beginWetEdgeDebug: () => ({ start: 0, label: null }),
      endWetEdgeDebug: vi.fn(),
    };

    expect(flushStrokeAccumulatorPrimaryBatch(host, true)).toBe(true);
    expect(flushStrokeAccumulatorSecondaryBatches(host)).toBe(true);
    applyStrokeAccumulatorDualBlend(host);

    expect(primaryItemsCaptured).toHaveLength(1);
    expect(primaryItemsCaptured[0]!.copyBackToInput).toBe(false);
    expect(primaryItemsCaptured[0]!.inputTexture).toBe(scratchPool.zeroTile.texture);
    expect(dualItemsCaptured).toHaveLength(1);
    expect(dualItemsCaptured[0]!.copyBackToInput).toBe(false);
    expect(dualItemsCaptured[0]!.inputTexture).toBe(scratchPool.zeroTile.texture);
    expect(dualBlendDispatch).toHaveBeenCalledTimes(1);
    expect(wetEdgeDispatch).toHaveBeenCalledTimes(1);

    const dualBlendItems = dualBlendDispatch.mock.calls[0]![1] as DualBlendSparseTileItem[];
    const wetEdgeItems = wetEdgeDispatch.mock.calls[0]![1] as WetEdgeSparseTileItem[];
    expect(dualBlendItems).toHaveLength(1);
    expect(wetEdgeItems).toHaveLength(1);
    // Incremental rect must be tightly bounded around (2000, 2000), NOT the 4700x4700 dirtyRect
    expect(dualBlendItems[0]!.bbox.width).toBeLessThan(200);
    expect(dualBlendItems[0]!.bbox.height).toBeLessThan(200);
    expect(wetEdgeItems[0]!.bbox).toEqual(dualBlendItems[0]!.bbox);
  });

  it('produces identical final pixels for multi-batch incremental WetEdge+DualBrush+StrokePattern vs full-dirtyRect pass', () => {
    const width = 128;
    const height = 64;
    const primaryAccum = new Float32Array(width * height);
    const dualMask = new Float32Array(width * height);
    const incrementalDisplay = new Float32Array(width * height);
    const fullDisplay = new Float32Array(width * height);

    const patternValue = (x: number, y: number) => 0.35 + 0.65 * (((x * 13 + y * 29) % 31) / 30);
    const postProcessPixel = (x: number, y: number, primaryA: number, dualA: number): number => {
      if (primaryA < 0.001) return 0;
      const patterned = Math.max(0, Math.min(1, primaryA * patternValue(x, y)));
      const dualBlended = Math.max(0, Math.min(1, patterned * dualA));
      // Wet edge non-linear rim amplification (pure per-pixel)
      const wetEdge =
        dualBlended < 0.004
          ? dualBlended
          : Math.min(1, dualBlended * (0.7 + 0.6 * (1 - dualBlended)));
      return wetEdge;
    };

    const stampCircle = (
      target: Float32Array,
      cx: number,
      cy: number,
      radius: number,
      flow: number
    ): Rect => {
      const left = Math.max(0, Math.floor(cx - radius));
      const top = Math.max(0, Math.floor(cy - radius));
      const right = Math.min(width, Math.ceil(cx + radius));
      const bottom = Math.min(height, Math.ceil(cy + radius));
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const dist = Math.hypot(x - cx, y - cy);
          if (dist >= radius) continue;
          const dabA = (1 - dist / radius) * flow;
          const idx = y * width + x;
          target[idx] = Math.min(1, target[idx]! + dabA * (1 - target[idx]!));
        }
      }
      return { left, top, right, bottom };
    };

    // Simulate 4 overlapping batches moving across the canvas
    const batches = [
      { px: 20, py: 32, pr: 14, dx: 22, dy: 30, dr: 12 },
      { px: 38, py: 32, pr: 14, dx: 36, dy: 34, dr: 12 },
      { px: 64, py: 32, pr: 14, dx: 66, dy: 31, dr: 12 },
      { px: 96, py: 32, pr: 14, dx: 95, dy: 33, dr: 12 },
    ];

    let fullDirtyRect: Rect | null = null;
    for (const batch of batches) {
      const primaryBatchRect = stampCircle(primaryAccum, batch.px, batch.py, batch.pr, 0.55);
      const dualBatchRect = stampCircle(dualMask, batch.dx, batch.dy, batch.dr, 0.75);
      const batchUnion = unionLogicalRects(primaryBatchRect, dualBatchRect);
      fullDirtyRect = unionLogicalRects(fullDirtyRect, batchUnion);
      const incrementalRect = padAndClampLogicalRect({
        rect: batchUnion,
        width,
        height,
        pad: 4,
      })!;

      for (let y = incrementalRect.top; y < incrementalRect.bottom; y += 1) {
        for (let x = incrementalRect.left; x < incrementalRect.right; x += 1) {
          const idx = y * width + x;
          incrementalDisplay[idx] = postProcessPixel(x, y, primaryAccum[idx]!, dualMask[idx]!);
        }
      }
    }

    expect(fullDirtyRect).not.toBeNull();
    for (let y = fullDirtyRect!.top; y < fullDirtyRect!.bottom; y += 1) {
      for (let x = fullDirtyRect!.left; x < fullDirtyRect!.right; x += 1) {
        const idx = y * width + x;
        fullDisplay[idx] = postProcessPixel(x, y, primaryAccum[idx]!, dualMask[idx]!);
      }
    }

    let maxDiff = 0;
    for (let i = 0; i < width * height; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(incrementalDisplay[i]! - fullDisplay[i]!));
    }
    expect(maxDiff).toBe(0);
  });
});
