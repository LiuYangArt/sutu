import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuTransformRenderParams,
  SparseScratchCompositeSource,
  StrokeCompositeMode,
} from '../types';
import type { TileCoord, TileRect } from './GpuLayerStore';
import {
  blendLayerIntoCurrent,
  drawDisplayTileInstances,
  resolveAboveNormalRunTile,
  resolveBelowCompositeTile,
  resolveLayerTileRef,
  resolveTilingPreviewCellOffsets,
  type GpuCanvasRendererCompositeContext,
  type TileSourceRef,
  type TilingPreviewLayout,
} from './gpuCanvasRendererComposite';
import {
  isNonEmptyRect,
  planAboveLayerStack,
  resolveAdaptiveTileCacheLimit,
  resolveComposedOverlayInvalidation,
  shouldSkipActiveScratchComposite,
  type ComposedFrameOverlayState,
  type LruTileTextureCache,
} from './gpuTileCompositeCache';
import type { GpuBindGroupCache } from './gpuBindGroupCache';
import type { GpuUniformBatchBuffer } from './gpuUniformBatchBuffer';
import {
  drawViewportDisplayTiles,
  type ViewportDisplayPipelineResources,
  type ViewportTransformParams,
} from './gpuViewportDisplay';
import type { GpuSkyspherePanoramaSource } from './gpuSkyspherePanoramaSource';

export interface LayerStackDisplayPassContext {
  device: GPUDevice;
  width: number;
  height: number;
  presentationWidth: number;
  presentationHeight: number;
  tileSize: number;
  displayPipeline: GPURenderPipeline;
  canvasView: GPUTextureView | null;
  finishDisplay?: (encoder: GPUCommandEncoder) => void;
  viewportTransform: ViewportTransformParams | null;
  viewportDisplayResources: ViewportDisplayPipelineResources;
  viewportDisplayUniforms: GpuUniformBatchBuffer;
  bindGroupCache: GpuBindGroupCache;
  skyspherePanorama: GpuSkyspherePanoramaSource;
  transparentLayerTexture: GPUTexture;
  transparentLayerView: GPUTextureView;
  compositeContext: GpuCanvasRendererCompositeContext;
  belowCache: LruTileTextureCache;
  aboveCache: LruTileTextureCache;
  composedCache: LruTileTextureCache;
  getTileKey: (coord: TileCoord) => string;
  getTileRect: (coord: TileCoord) => TileRect;
  getTilesForRect: (rect: Rect) => TileCoord[];
  createTileRenderTexture: (label: string) => GPUTexture;
  resolveActiveLayerSource: (args: {
    encoder: GPUCommandEncoder;
    coord: TileCoord;
    tileRect: TileRect;
    activeLayer: GpuRenderableLayer;
    activeSource: TileSourceRef;
    scratchView: GPUTextureView | null;
    scratchOriginX?: number;
    scratchOriginY?: number;
    skipScratchComposite: boolean;
    selectionView: GPUTextureView;
    strokeOpacity: number;
    compositeMode: StrokeCompositeMode;
    renderScale: number;
    gradientPreview: GpuGradientRenderParams | null;
    curvesPreview: GpuCurvesRenderParams | null;
    transformPreview: GpuTransformRenderParams | null;
    allocateCompositeUniformIndex: () => number;
  }) => TileSourceRef;
  allocateCompositeUniformIndex: () => number;
  flushUniformBuffers: () => void;
  recordComposedCacheHit: () => void;
  recordComposedCacheMiss: () => void;
}

export interface LayerStackDisplayPassParams {
  activeVisibleTiles: readonly TileCoord[];
  belowLayers: GpuRenderableLayer[];
  activeLayer: GpuRenderableLayer | null;
  aboveLayers: GpuRenderableLayer[];
  scratchTexture: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  scratchView: GPUTextureView | null;
  scratchDirtyRect: Rect | null | undefined;
  scratchUpdateRect: Rect | null | undefined;
  scratchStrokeSessionId: number | null;
  strokeOpacity: number;
  compositeMode: StrokeCompositeMode;
  renderScale: number;
  selectionView: GPUTextureView;
  hasActiveSelectionMask: boolean;
  selectionBounds: Rect | null;
  selectionMaskGeneration: number;
  gradientPreview: GpuGradientRenderParams | null;
  curvesPreview: GpuCurvesRenderParams | null;
  transformPreview: GpuTransformRenderParams | null;
  tilingPreviewEnabled: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
  previousOverlayState: ComposedFrameOverlayState | null;
}

export interface LayerStackDisplayPassResult {
  nextOverlayState: ComposedFrameOverlayState;
  composedTileCount: number;
  recompositedTileCount: number;
}

interface DisplayTileDrawEntry {
  tileView: GPUTextureView;
  tileRect: TileRect;
}

function buildNextOverlayState(
  params: LayerStackDisplayPassParams,
  width: number,
  height: number
): ComposedFrameOverlayState {
  const fullDocRect: Rect = { left: 0, top: 0, right: width, bottom: height };
  const hasActiveTransform = Boolean(
    params.transformPreview && params.transformPreview.layerId === params.activeLayer?.id
  );
  if (params.gradientPreview) {
    return {
      mode: 'gradient',
      scratchTexture: null,
      strokeSessionId: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      selectionMaskGeneration: params.selectionMaskGeneration,
      hasFullDirtyRect: !params.gradientPreview.dirtyRect,
      dirtyRect: params.gradientPreview.dirtyRect ?? fullDocRect,
      updateRect: params.gradientPreview.dirtyRect ?? fullDocRect,
    };
  }
  if (params.curvesPreview) {
    return {
      mode: 'curves',
      scratchTexture: null,
      strokeSessionId: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      selectionMaskGeneration: params.selectionMaskGeneration,
      hasFullDirtyRect: !params.curvesPreview.dirtyRect,
      dirtyRect: params.curvesPreview.dirtyRect ?? fullDocRect,
      updateRect: params.curvesPreview.dirtyRect ?? fullDocRect,
    };
  }
  if (hasActiveTransform && params.transformPreview) {
    return {
      mode: 'transform',
      scratchTexture: null,
      strokeSessionId: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      selectionMaskGeneration: params.selectionMaskGeneration,
      hasFullDirtyRect: !params.transformPreview.dirtyRect,
      dirtyRect: params.transformPreview.dirtyRect ?? fullDocRect,
      updateRect: params.transformPreview.dirtyRect ?? fullDocRect,
    };
  }
  if ((params.scratchTexture && params.scratchView) || params.scratchSource) {
    const hasFullDirtyRect = params.scratchDirtyRect === undefined;
    const dirtyRect = hasFullDirtyRect
      ? fullDocRect
      : isNonEmptyRect(params.scratchDirtyRect)
        ? { ...params.scratchDirtyRect }
        : null;
    const updateRect =
      params.scratchUpdateRect === undefined
        ? dirtyRect
        : isNonEmptyRect(params.scratchUpdateRect)
          ? { ...params.scratchUpdateRect }
          : null;
    return {
      mode: 'scratch',
      scratchTexture: params.scratchTexture,
      scratchSource: params.scratchSource ?? null,
      strokeSessionId: params.scratchStrokeSessionId,
      strokeOpacity: params.strokeOpacity,
      compositeMode: params.compositeMode,
      renderScale: params.renderScale,
      selectionMaskGeneration: params.selectionMaskGeneration,
      hasFullDirtyRect,
      dirtyRect,
      updateRect,
    };
  }
  return {
    mode: 'none',
    scratchTexture: null,
    strokeSessionId: null,
    strokeOpacity: 1,
    compositeMode: 'paint',
    renderScale: 1,
    selectionMaskGeneration: params.selectionMaskGeneration,
    hasFullDirtyRect: false,
    dirtyRect: null,
    updateRect: null,
  };
}

export function executeLayerStackDisplayPass(
  ctx: LayerStackDisplayPassContext,
  params: LayerStackDisplayPassParams
): LayerStackDisplayPassResult {
  const { activeVisibleTiles, belowLayers, activeLayer, aboveLayers } = params;
  const cacheLimit = resolveAdaptiveTileCacheLimit(activeVisibleTiles.length);
  ctx.belowCache.setCapacity(cacheLimit, true);
  ctx.aboveCache.setCapacity(cacheLimit, true);
  ctx.composedCache.setCapacity(cacheLimit, true);

  const nextOverlayState = buildNextOverlayState(params, ctx.width, ctx.height);
  const invalidation = resolveComposedOverlayInvalidation({
    prev: params.previousOverlayState,
    next: nextOverlayState,
    hasActiveSelectionMask: params.hasActiveSelectionMask,
    selectionBounds: params.selectionBounds,
  });

  if (invalidation.invalidateAll) {
    ctx.composedCache.markAllDirty();
  } else if (invalidation.dirtyRect) {
    for (const coord of ctx.getTilesForRect(invalidation.dirtyRect)) {
      ctx.composedCache.markDirty(ctx.getTileKey(coord));
    }
  }

  const group = params.transformPreview?.groupTransforms;
  const aboveSteps = group
    ? aboveLayers.map((layer) => ({ kind: 'single' as const, layer }))
    : planAboveLayerStack(aboveLayers);
  const tilingPreviewCellOffsets = resolveTilingPreviewCellOffsets(params.tilingPreviewLayout);

  const encoder = ctx.device.createCommandEncoder();
  const displayEntries: DisplayTileDrawEntry[] = [];
  let recompositedTileCount = 0;

  for (const coord of activeVisibleTiles) {
    const rect = ctx.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;

    const tileKey = ctx.getTileKey(coord);
    const cachedComposed = ctx.composedCache.getClean(tileKey);
    if (cachedComposed) {
      ctx.recordComposedCacheHit();
      displayEntries.push({ tileView: cachedComposed.view, tileRect: rect });
      continue;
    }

    ctx.recordComposedCacheMiss();
    recompositedTileCount += 1;

    let current = resolveBelowCompositeTile(ctx.compositeContext, {
      encoder,
      coord,
      tileRect: rect,
      belowLayers,
    });

    const composedEntry = ctx.composedCache.acquireForWrite(
      tileKey,
      () => ctx.createTileRenderTexture(`Composed Tile ${tileKey}`),
      true
    );
    const composedTargetRef: TileSourceRef = {
      texture: composedEntry.texture,
      view: composedEntry.view,
      source: 'composed-cache',
    };

    // Pre-resolve non-transparent above steps for this tile so the actual last blend
    // renders directly into composedEntry.texture with zero Tile Work -> Composed copies.
    const nonEmptyAboveDraws: Array<{ layer: GpuRenderableLayer; source: TileSourceRef }> = [];
    for (const step of aboveSteps) {
      if (step.kind === 'normal-run') {
        const cachedAbove = resolveAboveNormalRunTile(ctx.compositeContext, {
          encoder,
          coord,
          tileRect: rect,
          runId: step.runId,
          layers: step.layers,
        });
        if (cachedAbove.source !== 'transparent') {
          nonEmptyAboveDraws.push({
            layer: {
              id: `above-run-${step.runId}`,
              visible: true,
              opacity: 100,
              blendMode: 'normal',
              revision: 0,
            },
            source: cachedAbove,
          });
        }
      } else {
        const source = resolveLayerTileRef(ctx.compositeContext, step.layer.id, coord);
        if (
          (source.source !== 'transparent' || group?.some((t) => t.layerId === step.layer.id)) &&
          step.layer.opacity > 0
        ) {
          nonEmptyAboveDraws.push({ layer: step.layer, source });
        }
      }
    }

    if (activeLayer) {
      const baseActiveSource = resolveLayerTileRef(ctx.compositeContext, activeLayer.id, coord);
      const sparseTile = params.scratchSource
        ? params.scratchSource.getTileForDocTile(rect.originX, rect.originY, params.renderScale)
        : null;
      const tileScratchView = params.scratchSource
        ? (sparseTile?.view ?? null)
        : params.scratchView;
      const skipScratchComposite = shouldSkipActiveScratchComposite({
        tileRect: rect,
        scratchView: tileScratchView,
        strokeOpacity: params.strokeOpacity,
        scratchDirtyRect: params.scratchDirtyRect,
        hasActiveSelectionMask: params.hasActiveSelectionMask,
        selectionBounds: params.selectionBounds,
      });
      const activeSource = ctx.resolveActiveLayerSource({
        encoder,
        coord,
        tileRect: rect,
        activeLayer,
        activeSource: baseActiveSource,
        scratchView: tileScratchView,
        scratchOriginX: sparseTile?.originX ?? 0,
        scratchOriginY: sparseTile?.originY ?? 0,
        skipScratchComposite,
        selectionView: params.selectionView,
        strokeOpacity: params.strokeOpacity,
        compositeMode: params.compositeMode,
        renderScale: params.renderScale,
        gradientPreview: params.gradientPreview,
        curvesPreview: params.curvesPreview,
        transformPreview: params.transformPreview,
        allocateCompositeUniformIndex: ctx.allocateCompositeUniformIndex,
      });

      const activeIsFinalBlend = nonEmptyAboveDraws.length === 0;
      current = blendLayerIntoCurrent(ctx.compositeContext, {
        encoder,
        current,
        layer: activeLayer,
        source: activeSource,
        tileRect: rect,
        targetOverride: activeIsFinalBlend ? composedTargetRef : undefined,
      });
    }

    for (let i = 0; i < nonEmptyAboveDraws.length; i += 1) {
      const item = nonEmptyAboveDraws[i]!;
      const isFinalStep = i === nonEmptyAboveDraws.length - 1;
      const transformPreview = group?.find((t) => t.layerId === item.layer.id);
      // Blend immediately before the shared tile scratch is reused for the next layer.
      const source = transformPreview
        ? ctx.resolveActiveLayerSource({
            encoder,
            coord,
            tileRect: rect,
            activeLayer: item.layer,
            activeSource: item.source,
            scratchView: null,
            skipScratchComposite: true,
            selectionView: params.selectionView,
            strokeOpacity: 1,
            compositeMode: params.compositeMode,
            renderScale: params.renderScale,
            gradientPreview: null,
            curvesPreview: null,
            transformPreview,
            allocateCompositeUniformIndex: ctx.allocateCompositeUniformIndex,
          })
        : item.source;
      current = blendLayerIntoCurrent(ctx.compositeContext, {
        encoder,
        current,
        layer: item.layer,
        source,
        tileRect: rect,
        targetOverride: isFinalStep ? composedTargetRef : undefined,
      });
    }

    if (current.texture !== composedEntry.texture) {
      encoder.copyTextureToTexture(
        { texture: current.texture },
        { texture: composedEntry.texture },
        [ctx.tileSize, ctx.tileSize, 1]
      );
    }

    displayEntries.push({ tileView: composedEntry.view, tileRect: rect });
  }

  // Single display RenderPass: dedicated offscreen panorama in 3D skysphere mode,
  // viewport-projected Swapchain pass when viewport transform is configured, or
  // legacy 1:1 full-document Swapchain pass when viewportTransform is null.
  if (ctx.skyspherePanorama.isEnabled()) {
    ctx.skyspherePanorama.renderTiles({
      encoder,
      resources: ctx.viewportDisplayResources,
      uniforms: ctx.viewportDisplayUniforms,
      bindGroupCache: ctx.bindGroupCache,
      entries: displayEntries,
      docWidth: ctx.width,
      docHeight: ctx.height,
      tileSize: ctx.tileSize,
      recompositedTileCount,
    });
  } else if (ctx.viewportTransform && ctx.canvasView) {
    const displayPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: ctx.canvasView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    drawViewportDisplayTiles({
      device: ctx.device,
      pass: displayPass,
      resources: ctx.viewportDisplayResources,
      uniforms: ctx.viewportDisplayUniforms,
      bindGroupCache: ctx.bindGroupCache,
      entries: displayEntries,
      docWidth: ctx.width,
      docHeight: ctx.height,
      tileSize: ctx.tileSize,
      presentationWidth: ctx.presentationWidth,
      presentationHeight: ctx.presentationHeight,
      transform: ctx.viewportTransform,
      tilingPreviewEnabled: params.tilingPreviewEnabled,
      tilingPreviewLayout: params.tilingPreviewLayout,
    });
    displayPass.end();
  } else if (ctx.canvasView) {
    const displayPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: ctx.canvasView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    displayPass.setPipeline(ctx.displayPipeline);
    for (const entry of displayEntries) {
      drawDisplayTileInstances(ctx.compositeContext, {
        pass: displayPass,
        tileView: entry.tileView,
        tileRect: entry.tileRect,
        uniformIndex: 0,
        allocateUniformIndex: ctx.allocateCompositeUniformIndex,
        tilingPreviewEnabled: params.tilingPreviewEnabled,
        tilingPreviewCellOffsets,
      });
    }
    displayPass.end();
  }

  ctx.finishDisplay?.(encoder);
  ctx.flushUniformBuffers();
  ctx.device.queue.submit([encoder.finish()]);

  // Trim LRU caches after queue.submit so deferGpuResourceDestroy waits for this frame's work.
  ctx.belowCache.trimToCapacity();
  ctx.aboveCache.trimToCapacity();
  ctx.composedCache.trimToCapacity();

  return {
    nextOverlayState,
    composedTileCount: displayEntries.length,
    recompositedTileCount,
  };
}
