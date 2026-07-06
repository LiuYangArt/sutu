import { useCallback, type MutableRefObject, type RefObject } from 'react';
import type { Layer } from '@/stores/document';
import type { Rect } from '@/utils/strokeBuffer';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TilingPreviewLayout } from '../tilingPreview';
import type { GpuCanvasRenderer, GpuRenderableLayer } from '@/gpu';
import type {
  FreeTransformGpuCommitPayload,
  FreeTransformGpuPreviewPayload,
} from '../useFreeTransformTool';
import { logGpuTransformDiag } from '../transformGpuDiag';
import {
  GPU_TILE_SIZE,
  inflateTransformDirtyRect,
  resolveTileCoordsForRectWithFallback,
} from './shared';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';

interface GpuTransformMetricsSnapshot {
  previewFrames: number;
  previewTotalMs: number;
  commitCount: number;
  commitTotalMs: number;
  fallbackCount: number;
  lastFallbackReason: string | null;
}

interface UseCanvasGpuTransformPipelineParams {
  width: number;
  height: number;
  layers: Layer[];
  gpuDisplayActive: boolean;
  gpuTransformPipelineV1Enabled: boolean;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  activeGpuTransformPreviewRef: MutableRefObject<FreeTransformGpuPreviewPayload | null>;
  gpuCanvasClearedForCpuRef: MutableRefObject<boolean>;
  gpuTransformMetricsRef: MutableRefObject<GpuTransformMetricsSnapshot>;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: () => boolean;
  tilingPreviewLayout: TilingPreviewLayout;
  markLayerDirty: (layerId: string) => void;
  compositeAndRender: () => void;
}

export function useCanvasGpuTransformPipeline({
  width,
  height,
  layers,
  gpuDisplayActive,
  gpuTransformPipelineV1Enabled,
  canvasRef,
  layerRendererRef,
  gpuRendererRef,
  activeGpuTransformPreviewRef,
  gpuCanvasClearedForCpuRef,
  gpuTransformMetricsRef,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  tilingPreviewLayout,
  markLayerDirty,
  compositeAndRender,
}: UseCanvasGpuTransformPipelineParams) {
  const handleGpuTransformFallback = useCallback(
    (reason: string, error?: unknown): void => {
      logGpuTransformDiag('Canvas', 'handleGpuTransformFallback', {
        reason,
        hasError: error !== undefined,
        errorName: error instanceof Error ? error.name : undefined,
        errorMessage: error instanceof Error ? error.message : undefined,
      });
      activeGpuTransformPreviewRef.current = null;
      const metrics = gpuTransformMetricsRef.current;
      metrics.fallbackCount += 1;
      metrics.lastFallbackReason = reason;
      if (error !== undefined) {
        console.warn('[TransformGpuFallback]', { reason, error });
      } else {
        console.warn('[TransformGpuFallback]', { reason });
      }
    },
    [activeGpuTransformPreviewRef, gpuTransformMetricsRef]
  );

  const resolveTransformDirtyTiles = useCallback(
    (dirtyRect: Rect | null | undefined, sourceEdgePaddingPx?: number) => {
      return resolveTileCoordsForRectWithFallback(
        inflateTransformDirtyRect(dirtyRect, sourceEdgePaddingPx),
        width,
        height,
        GPU_TILE_SIZE
      );
    },
    [height, width]
  );

  const renderGpuTransformPreview = useCallback(
    (payload: FreeTransformGpuPreviewPayload): boolean => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:fail', {
          reason,
          activeLayerId: payload.activeLayerId,
          transformCount: payload.transforms.length,
        });
        return false;
      };
      logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:start', {
        activeLayerId: payload.activeLayerId,
        transformCount: payload.transforms.length,
      });
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) {
        return fail('pipeline-gate-disabled');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return fail('renderer-unavailable');
      if (payload.transforms.length !== 1) return fail('unsupported-transform-count');
      const transform = payload.transforms[0];
      if (!transform) return fail('missing-transform');
      if (!transform.baseLayerCanvas) return fail('missing-base-layer-canvas');
      if (payload.activeLayerId !== transform.layerId) return fail('active-layer-mismatch');
      const startMs = performance.now();
      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          if (visibleLayer.id === transform.layerId) {
            gpuRenderer.syncLayerTilesFromCanvas(
              visibleLayer.id,
              transform.baseLayerCanvas,
              resolveTransformDirtyTiles(transform.dirtyRect, transform.sourceEdgePaddingPx)
            );
            continue;
          }
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }
        gpuRenderer.renderLayerStackFrameWithTransformPreview({
          layers: visibleGpuLayers,
          activeLayerId: transform.layerId,
          transforms: payload.transforms,
          tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
          tilingPreviewLayout,
        });
        activeGpuTransformPreviewRef.current = payload;
        const ctx = canvasRef.current?.getContext('2d');
        ctx?.clearRect(0, 0, width, height);
        gpuCanvasClearedForCpuRef.current = false;
        const metrics = gpuTransformMetricsRef.current;
        metrics.previewFrames += 1;
        metrics.previewTotalMs += performance.now() - startMs;
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:success', {
          layerId: transform.layerId,
          quality: transform.quality,
          dirtyRect: transform.dirtyRect,
          durationMs: performance.now() - startMs,
        });
        return true;
      } catch (error) {
        console.warn('[TransformGpuPreview] Failed to render preview', error);
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:exception', {
          layerId: transform.layerId,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [
      activeGpuTransformPreviewRef,
      canvasRef,
      getVisibleGpuRenderableLayers,
      gpuCanvasClearedForCpuRef,
      gpuDisplayActive,
      gpuRendererRef,
      gpuTransformMetricsRef,
      gpuTransformPipelineV1Enabled,
      height,
      layerRendererRef,
      resolveGpuTilingPreviewEnabled,
      resolveTransformDirtyTiles,
      width,
    ]
  );

  const clearGpuTransformPreview = useCallback(
    (sourceIds?: readonly string[], reason: string = 'unspecified') => {
      logGpuTransformDiag('Canvas', 'clearGpuTransformPreview', {
        reason,
        sourceIdCount: sourceIds?.length ?? 0,
        hadActivePreview: !!activeGpuTransformPreviewRef.current,
      });
      const gpuRenderer = gpuRendererRef.current;
      if (gpuRenderer) {
        gpuRenderer.releaseTransformSources(sourceIds);
      }
      activeGpuTransformPreviewRef.current = null;
    },
    [activeGpuTransformPreviewRef, gpuRendererRef]
  );

  const commitGpuTransformWithReadback = useCallback(
    async (params: FreeTransformGpuCommitPayload): Promise<boolean> => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:fail', {
          reason,
          layerId: params.layerId,
        });
        return false;
      };
      logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:start', {
        layerId: params.layerId,
        dirtyRect: params.transform.dirtyRect,
      });
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) {
        return fail('pipeline-gate-disabled');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return fail('renderer-unavailable');
      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return fail('target-layer-not-editable');
      }
      const layer = renderer.getLayer(params.layerId);
      if (!layer) return fail('layer-missing-in-renderer');
      const startMs = performance.now();
      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          if (visibleLayer.id === params.layerId) {
            gpuRenderer.syncLayerTilesFromCanvas(
              visibleLayer.id,
              params.baseLayerCanvas,
              resolveTransformDirtyTiles(
                params.transform.dirtyRect,
                params.transform.sourceEdgePaddingPx
              )
            );
            continue;
          }
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }
        const committedTiles = gpuRenderer.commitTransform({
          layerId: params.layerId,
          transform: params.transform,
          baseLayerCanvas: params.baseLayerCanvas,
        });
        if (committedTiles.length <= 0) return fail('no-tiles-committed');
        trackCanvasDirtyTiles(params.layerId, committedTiles, GPU_TILE_SIZE);
        await gpuRenderer.readbackTilesToLayer({
          layerId: params.layerId,
          tiles: committedTiles,
          targetCtx: layer.ctx,
        });
        markLayerDirty(params.layerId);
        compositeAndRender();
        const metrics = gpuTransformMetricsRef.current;
        metrics.commitCount += 1;
        metrics.commitTotalMs += performance.now() - startMs;
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:success', {
          layerId: params.layerId,
          committedTiles: committedTiles.length,
          durationMs: performance.now() - startMs,
        });
        return true;
      } catch (error) {
        console.warn('[TransformGpuCommit] Failed to commit transform', {
          layerId: params.layerId,
          error,
        });
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:exception', {
          layerId: params.layerId,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [
      compositeAndRender,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      gpuTransformMetricsRef,
      gpuTransformPipelineV1Enabled,
      layerRendererRef,
      layers,
      markLayerDirty,
      resolveTransformDirtyTiles,
    ]
  );

  const transformGpuSelectionMask = useCallback(
    (params: {
      selectionMask: ImageData;
      transform: FreeTransformGpuCommitPayload['transform'];
    }): ImageData | null => {
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) return null;
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return null;
      try {
        return gpuRenderer.transformSelectionMask(params);
      } catch (error) {
        logGpuTransformDiag('Canvas', 'transformGpuSelectionMask:exception', {
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    [gpuDisplayActive, gpuRendererRef, gpuTransformPipelineV1Enabled]
  );

  return {
    handleGpuTransformFallback,
    renderGpuTransformPreview,
    clearGpuTransformPreview,
    commitGpuTransformWithReadback,
    transformGpuSelectionMask,
  };
}
