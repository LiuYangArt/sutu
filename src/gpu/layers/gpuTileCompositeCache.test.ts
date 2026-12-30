import { describe, expect, it, vi } from 'vitest';
import type { GpuRenderableLayer } from '../types';
import { getTilesForRect } from './gpuTileRect';
import {
  LruTileTextureCache,
  computeVisibleDocRect,
  isAssociativeAboveBlendMode,
  planAboveLayerStack,
  resolveActiveVisibleTiles,
  resolveComposedOverlayInvalidation,
  shouldSkipActiveScratchComposite,
  type ComposedFrameOverlayState,
} from './gpuTileCompositeCache';

type Rgba = [number, number, number, number];

function makeLayer(
  overrides: Partial<GpuRenderableLayer> & Pick<GpuRenderableLayer, 'id'>
): GpuRenderableLayer {
  return {
    id: overrides.id,
    visible: overrides.visible ?? true,
    opacity: overrides.opacity ?? 100,
    blendMode: overrides.blendMode ?? 'normal',
    revision: overrides.revision ?? 0,
  };
}

function hashNoise01(x: number, y: number): number {
  const n = Math.imul(x >>> 0, 1973) + Math.imul(y >>> 0, 9277) + 89173;
  const m = ((n << 13) ^ n) >>> 0;
  const t = (Math.imul(m, Math.imul(Math.imul(m, m), 15731) + 789221) + 1376312589) >>> 0;
  return (t & 0x00ffffff) / 16777215;
}

function channelOverlay(base: number, blend: number): number {
  return base < 0.5 ? 2 * base * blend : 1 - 2 * (1 - base) * (1 - blend);
}

/** Exact CPU mirror of tileLayerBlend.wgsl for normal, dissolve, and multiply. */
function blendPixelLikeWgsl(
  dst: Rgba,
  src: Rgba,
  opacity: number,
  blendMode: GpuRenderableLayer['blendMode'],
  globalX: number,
  globalY: number
): Rgba {
  let srcAlpha = Math.max(0, Math.min(1, src[3] * opacity));
  if (blendMode === 'dissolve') {
    const noise = hashNoise01(globalX, globalY);
    srcAlpha = Math.max(0, Math.min(1, channelOverlay(srcAlpha, noise)));
  }
  if (srcAlpha <= 0.0001) return [...dst];
  const dstAlpha = dst[3];
  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 0.0001) return [0, 0, 0, 0];

  const blended: [number, number, number] =
    blendMode === 'multiply' && dstAlpha > 1e-4
      ? [dst[0] * src[0], dst[1] * src[1], dst[2] * src[2]]
      : [src[0], src[1], src[2]];

  return [
    Math.min(
      1,
      Math.max(
        0,
        (src[0] * srcAlpha * (1 - dstAlpha) +
          dst[0] * dstAlpha * (1 - srcAlpha) +
          blended[0] * dstAlpha * srcAlpha) /
          outAlpha
      )
    ),
    Math.min(
      1,
      Math.max(
        0,
        (src[1] * srcAlpha * (1 - dstAlpha) +
          dst[1] * dstAlpha * (1 - srcAlpha) +
          blended[1] * dstAlpha * srcAlpha) /
          outAlpha
      )
    ),
    Math.min(
      1,
      Math.max(
        0,
        (src[2] * srcAlpha * (1 - dstAlpha) +
          dst[2] * dstAlpha * (1 - srcAlpha) +
          blended[2] * dstAlpha * srcAlpha) /
          outAlpha
      )
    ),
    outAlpha,
  ];
}

describe('aboveCacheTiles associativity and pixel parity', () => {
  it('only marks normal as associative and strictly excludes dissolve and other blend modes', () => {
    expect(isAssociativeAboveBlendMode('normal')).toBe(true);
    expect(isAssociativeAboveBlendMode('dissolve')).toBe(false);
    expect(isAssociativeAboveBlendMode('multiply')).toBe(false);
    expect(isAssociativeAboveBlendMode('screen')).toBe(false);
    expect(isAssociativeAboveBlendMode('overlay')).toBe(false);
    expect(isAssociativeAboveBlendMode('luminosity')).toBe(false);
  });

  it('merges contiguous normal runs (>= 2) and never merges dissolve or multiply layers', () => {
    const layers = [
      makeLayer({ id: 'n1', opacity: 35, blendMode: 'normal' }),
      makeLayer({ id: 'n2', opacity: 60, blendMode: 'normal' }),
      makeLayer({ id: 'd1', opacity: 45, blendMode: 'dissolve' }),
      makeLayer({ id: 'd2', opacity: 50, blendMode: 'dissolve' }),
      makeLayer({ id: 'n3', opacity: 80, blendMode: 'normal' }),
      makeLayer({ id: 'm1', opacity: 70, blendMode: 'multiply' }),
      makeLayer({ id: 'n4', opacity: 25, blendMode: 'normal' }),
      makeLayer({ id: 'n5', opacity: 40, blendMode: 'normal' }),
      makeLayer({ id: 'n6', opacity: 90, blendMode: 'normal' }),
    ];

    const steps = planAboveLayerStack(layers);
    expect(
      steps.map((s) =>
        s.kind === 'layer' ? `L:${s.layer.id}` : `RUN:${s.layers.map((l) => l.id).join('+')}`
      )
    ).toEqual(['RUN:n1+n2', 'L:d1', 'L:d2', 'L:n3', 'L:m1', 'RUN:n4+n5+n6']);
  });

  it('matches sequential per-layer blending pixel-for-pixel for translucent normal runs and mixed dissolve/multiply stacks', () => {
    const stackLayers = [
      makeLayer({ id: 'n1', opacity: 20, blendMode: 'normal' }),
      makeLayer({ id: 'n2', opacity: 55, blendMode: 'normal' }),
      makeLayer({ id: 'n3', opacity: 80, blendMode: 'normal' }),
      makeLayer({ id: 'd1', opacity: 40, blendMode: 'dissolve' }),
      makeLayer({ id: 'm1', opacity: 65, blendMode: 'multiply' }),
      makeLayer({ id: 'n4', opacity: 30, blendMode: 'normal' }),
      makeLayer({ id: 'n5', opacity: 70, blendMode: 'normal' }),
    ];
    const layerPixels: Record<string, Rgba> = {
      n1: [0.85, 0.2, 0.1, 0.7],
      n2: [0.1, 0.65, 0.9, 0.85],
      n3: [0.95, 0.8, 0.2, 0.5],
      d1: [0.3, 0.9, 0.4, 0.6],
      m1: [0.4, 0.5, 0.8, 0.9],
      n4: [0.2, 0.3, 0.7, 0.65],
      n5: [0.9, 0.4, 0.6, 0.75],
    };

    const steps = planAboveLayerStack(stackLayers);
    const backdrops: Rgba[] = [
      [0.0, 0.0, 0.0, 0.0],
      [0.2, 0.4, 0.6, 0.5],
      [0.9, 0.7, 0.3, 1.0],
    ];

    for (let i = 0; i < backdrops.length; i += 1) {
      const base = backdrops[i]!;
      const gx = 17 + i * 31;
      const gy = 29 + i * 47;

      // Ground truth: sequential layer-by-layer blend
      let expected: Rgba = [...base];
      for (const layer of stackLayers) {
        expected = blendPixelLikeWgsl(
          expected,
          layerPixels[layer.id]!,
          layer.opacity / 100,
          layer.blendMode,
          gx,
          gy
        );
      }

      // Planned execution with pre-composited normal-runs
      let actual: Rgba = [...base];
      for (const step of steps) {
        if (step.kind === 'normal-run') {
          let precomp: Rgba = [0, 0, 0, 0];
          for (const layer of step.layers) {
            precomp = blendPixelLikeWgsl(
              precomp,
              layerPixels[layer.id]!,
              layer.opacity / 100,
              'normal',
              gx,
              gy
            );
          }
          actual = blendPixelLikeWgsl(actual, precomp, 1.0, 'normal', gx, gy);
        } else {
          actual = blendPixelLikeWgsl(
            actual,
            layerPixels[step.layer.id]!,
            step.layer.opacity / 100,
            step.layer.blendMode,
            gx,
            gy
          );
        }
      }

      for (let ch = 0; ch < 4; ch += 1) {
        expect(Math.abs(actual[ch]! - expected[ch]!)).toBeLessThan(1e-6);
      }
    }
  });
});

describe('viewport tile culling and LRU texture cache', () => {
  it('computes visible doc rect and culls off-screen tiles on a 6000x6000 canvas', () => {
    const allTiles = getTilesForRect({
      rect: { left: 0, top: 0, right: 6000, bottom: 6000 },
      tileSize: 512,
      width: 6000,
      height: 6000,
    });
    expect(allTiles).toHaveLength(144);

    // Zoomed to 100% (displayScale=1), viewing 1280x720 window around doc (1000..2280, 1000..1720)
    const visibleDocRect = computeVisibleDocRect({
      offsetX: -1000,
      offsetY: -1000,
      displayScale: 1,
      containerWidth: 1280,
      containerHeight: 720,
      docWidth: 6000,
      docHeight: 6000,
    });
    expect(visibleDocRect).not.toBeNull();

    const activeTiles = resolveActiveVisibleTiles({
      allTiles,
      visibleDocRect,
      width: 6000,
      height: 6000,
      tilingPreviewEnabled: false,
      getTilesForRect: (rect) =>
        getTilesForRect({ rect, tileSize: 512, width: 6000, height: 6000 }),
    });
    expect(activeTiles.length).toBeGreaterThan(0);
    expect(activeTiles.length).toBeLessThanOrEqual(16);

    // Null visibleDocRect (skysphere3d fallback) returns full 144 tiles
    const fullTiles = resolveActiveVisibleTiles({
      allTiles,
      visibleDocRect: null,
      width: 6000,
      height: 6000,
      tilingPreviewEnabled: false,
      getTilesForRect: (rect) =>
        getTilesForRect({ rect, tileSize: 512, width: 6000, height: 6000 }),
    });
    expect(fullTiles).toHaveLength(144);

    // TileXY preview near seam includes wrapped edge tiles
    const seamDocRect = { left: -200, top: 0, right: 200, bottom: 400 };
    const tilingTiles = resolveActiveVisibleTiles({
      allTiles,
      visibleDocRect: seamDocRect,
      width: 6000,
      height: 6000,
      tilingPreviewEnabled: true,
      tilingPreviewLayout: 'tileXY',
      getTilesForRect: (rect) =>
        getTilesForRect({ rect, tileSize: 512, width: 6000, height: 6000 }),
    });
    expect(tilingTiles.some((t) => t.x === 0 && t.y === 0)).toBe(true);
    expect(tilingTiles.some((t) => t.x === 11 && t.y === 0)).toBe(true);
    expect(tilingTiles.length).toBeLessThan(16);
  });

  it('evicts oldest LRU tiles via deferGpuResourceDestroy and reuses dirty textures in place', async () => {
    let resolveWorkDone!: () => void;
    const workDonePromise = new Promise<void>((resolve) => {
      resolveWorkDone = resolve;
    });
    const device = {
      queue: {
        onSubmittedWorkDone: vi.fn(() => workDonePromise),
      },
    } as unknown as GPUDevice;

    const destroyed: string[] = [];
    const makeTexture = (id: string): GPUTexture =>
      ({
        label: id,
        createView: vi.fn(() => ({ label: `view-${id}` }) as unknown as GPUTextureView),
        destroy: vi.fn(() => {
          destroyed.push(id);
        }),
      }) as unknown as GPUTexture;

    const cache = new LruTileTextureCache(device, 2);
    const e0 = cache.acquireForWrite('0_0', () => makeTexture('t0'));
    const e1 = cache.acquireForWrite('1_0', () => makeTexture('t1'));
    // Touch 0_0 so 1_0 becomes LRU
    expect(cache.getClean('0_0')).toBe(e0);

    // Mark 0_0 dirty and rewrite in place: must reuse exact same texture & view without allocating
    cache.markDirty('0_0');
    expect(cache.getClean('0_0')).toBeNull();
    const createSpy = vi.fn(() => makeTexture('unused'));
    const reused = cache.acquireForWrite('0_0', createSpy);
    expect(createSpy).not.toHaveBeenCalled();
    expect(reused.texture).toBe(e0.texture);
    expect(reused.view).toBe(e0.view);

    // Adding 2_0 evicts 1_0, deferred (not synchronously destroyed)
    cache.acquireForWrite('2_0', () => makeTexture('t2'));
    expect(cache.size).toBe(2);
    expect(cache.getClean('1_0')).toBeNull();
    expect(e1.texture.destroy).not.toHaveBeenCalled();

    resolveWorkDone();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(destroyed).toEqual(['t1']);
  });
});

describe('active scratch skip and composedTileCache overlay invalidation', () => {
  const tileRect = { originX: 512, originY: 512, width: 512, height: 512 };
  const fakeView = {} as GPUTextureView;

  it('never skips scratch composite when no selection mask is active (whiteMaskView fallback)', () => {
    expect(
      shouldSkipActiveScratchComposite({
        tileRect,
        scratchView: fakeView,
        strokeOpacity: 1,
        scratchDirtyRect: { left: 600, top: 600, right: 900, bottom: 900 },
        hasActiveSelectionMask: false,
        selectionBounds: null,
      })
    ).toBe(false);
  });

  it('skips scratch composite when tile is outside scratchDirtyRect or active selectionBounds', () => {
    expect(
      shouldSkipActiveScratchComposite({
        tileRect,
        scratchView: fakeView,
        strokeOpacity: 1,
        scratchDirtyRect: { left: 0, top: 0, right: 300, bottom: 300 },
        hasActiveSelectionMask: false,
        selectionBounds: null,
      })
    ).toBe(true);

    expect(
      shouldSkipActiveScratchComposite({
        tileRect,
        scratchView: fakeView,
        strokeOpacity: 1,
        scratchDirtyRect: { left: 600, top: 600, right: 900, bottom: 900 },
        hasActiveSelectionMask: true,
        selectionBounds: { left: 0, top: 0, right: 400, bottom: 400 },
      })
    ).toBe(true);

    expect(
      shouldSkipActiveScratchComposite({
        tileRect,
        scratchView: fakeView,
        strokeOpacity: 1,
        scratchDirtyRect: { left: 600, top: 600, right: 900, bottom: 900 },
        hasActiveSelectionMask: true,
        selectionBounds: { left: 500, top: 500, right: 700, bottom: 700 },
      })
    ).toBe(false);
  });

  it('invalidates only incremental updateRect during steady stroke and union rect on stroke change', () => {
    const texA = {} as GPUTexture;
    const prev: ComposedFrameOverlayState = {
      mode: 'scratch',
      scratchTexture: texA,
      strokeSessionId: 1,
      strokeOpacity: 0.8,
      compositeMode: 'paint',
      renderScale: 1,
      selectionMaskGeneration: 3,
      dirtyRect: { left: 100, top: 100, right: 1200, bottom: 1200 },
      updateRect: { left: 900, top: 900, right: 1200, bottom: 1200 },
    };

    // Steady incremental move: only updateRect invalidated
    const steady = resolveComposedOverlayInvalidation({
      prev,
      next: {
        ...prev,
        dirtyRect: { left: 100, top: 100, right: 1400, bottom: 1400 },
        updateRect: { left: 1100, top: 1100, right: 1400, bottom: 1400 },
      },
      hasActiveSelectionMask: false,
      selectionBounds: null,
    });
    expect(steady.invalidateAll).toBe(false);
    expect(steady.dirtyRect).toEqual({ left: 1100, top: 1100, right: 1400, bottom: 1400 });

    // No new dabs flushed this frame: zero tiles invalidated
    const idleTick = resolveComposedOverlayInvalidation({
      prev,
      next: { ...prev, updateRect: null },
      hasActiveSelectionMask: false,
      selectionBounds: null,
    });
    expect(idleTick.invalidateAll).toBe(false);
    expect(idleTick.dirtyRect).toBeNull();

    // Selection mask changed mid-stroke: invalidates full stroke union
    const selectionChanged = resolveComposedOverlayInvalidation({
      prev,
      next: { ...prev, selectionMaskGeneration: 4, updateRect: null },
      hasActiveSelectionMask: true,
      selectionBounds: { left: 200, top: 200, right: 600, bottom: 600 },
    });
    expect(selectionChanged.invalidateAll).toBe(false);
    expect(selectionChanged.dirtyRect).toEqual({ left: 100, top: 100, right: 1200, bottom: 1200 });

    // Stroke ends (scratch -> none): invalidates previous stroke dirtyRect
    const ended = resolveComposedOverlayInvalidation({
      prev,
      next: {
        mode: 'none',
        scratchTexture: null,
        strokeSessionId: null,
        strokeOpacity: 1,
        compositeMode: 'paint',
        renderScale: 1,
        selectionMaskGeneration: 3,
        dirtyRect: null,
        updateRect: null,
      },
      hasActiveSelectionMask: false,
      selectionBounds: null,
    });
    expect(ended.invalidateAll).toBe(false);
    expect(ended.dirtyRect).toEqual({ left: 100, top: 100, right: 1200, bottom: 1200 });
  });
});
