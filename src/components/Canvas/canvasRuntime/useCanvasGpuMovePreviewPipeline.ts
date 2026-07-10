import { useCallback, useRef, type MutableRefObject, type RefObject } from 'react';
import type { GpuCanvasRenderer, GpuRenderableLayer, GpuTransformRenderParams } from '@/gpu';
import type { Rect } from '@/utils/strokeBuffer';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TransformBounds } from '@/types/transform';
import type { TilingPreviewLayout } from '../tilingPreview';
import { buildTranslationGpuTransformParams } from '../transformGpuBridge';
import { logMoveSelectionPerfDiag } from '../moveSelectionPerfDiag';
import { GPU_TILE_SIZE, resolveTileCoordsForRectWithFallback } from './shared';

interface MoveGpuPreviewSession {
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  baseLayerCanvas: HTMLCanvasElement;
  restoreLayerCanvas: HTMLCanvasElement;
  baseTiles: ReturnType<typeof resolveTileCoordsForRectWithFallback>;
  sourceBounds: TransformBounds;
  previousDx: number;
  previousDy: number;
  transform: GpuTransformRenderParams;
}

export interface PrepareMoveSelectionGpuPreviewParams {
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  baseLayerCanvas: HTMLCanvasElement;
  restoreLayerCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  baseDirtyRect: Rect | null;
}

export interface RenderMoveSelectionGpuPreviewParams {
  sessionId: string;
  dx: number;
  dy: number;
}

interface UseCanvasGpuMovePreviewPipelineParams {
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  gpuCanvasClearedForCpuRef: MutableRefObject<boolean>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: () => boolean;
  tilingPreviewLayout: TilingPreviewLayout;
}

export function useCanvasGpuMovePreviewPipeline({
  width,
  height,
  gpuDisplayActive,
  canvasRef,
  gpuCanvasClearedForCpuRef,
  layerRendererRef,
  gpuRendererRef,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  tilingPreviewLayout,
}: UseCanvasGpuMovePreviewPipelineParams) {
  const activeSessionRef = useRef<MoveGpuPreviewSession | null>(null);

  const syncNonActiveLayers = useCallback(
    (activeLayerId: string, visibleLayers: GpuRenderableLayer[]): boolean => {
      const gpuRenderer = gpuRendererRef.current;
      const layerRenderer = layerRendererRef.current;
      if (!gpuRenderer || !layerRenderer) return false;
      for (const layer of visibleLayers) {
        if (layer.id === activeLayerId) continue;
        const sourceLayer = layerRenderer.getLayer(layer.id);
        if (!sourceLayer) continue;
        gpuRenderer.syncLayerFromCanvas(layer.id, sourceLayer.canvas, layer.revision);
      }
      return true;
    },
    [gpuRendererRef, layerRendererRef]
  );

  const renderTransform = useCallback(
    (session: MoveGpuPreviewSession, transform: GpuTransformRenderParams): boolean => {
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return false;
      const visibleLayers = getVisibleGpuRenderableLayers();
      if (!syncNonActiveLayers(session.layerId, visibleLayers)) return false;
      gpuRenderer.renderLayerStackFrameWithTransformPreview({
        layers: visibleLayers,
        activeLayerId: session.layerId,
        transforms: [transform],
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        tilingPreviewLayout,
      });
      canvasRef.current?.getContext('2d')?.clearRect(0, 0, width, height);
      gpuCanvasClearedForCpuRef.current = false;
      return true;
    },
    [
      canvasRef,
      getVisibleGpuRenderableLayers,
      gpuCanvasClearedForCpuRef,
      gpuRendererRef,
      height,
      resolveGpuTilingPreviewEnabled,
      syncNonActiveLayers,
      tilingPreviewLayout,
      width,
    ]
  );

  const restoreSessionLayer = useCallback(
    (session: MoveGpuPreviewSession): void => {
      gpuRendererRef.current?.syncLayerTilesFromCanvas(
        session.layerId,
        session.restoreLayerCanvas,
        session.baseTiles
      );
    },
    [gpuRendererRef]
  );

  const prepareMoveSelectionGpuPreview = useCallback(
    (
      params: PrepareMoveSelectionGpuPreviewParams
    ): { sessionId: string; sourceId: string } | null => {
      if (!gpuDisplayActive) return null;
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return null;
      const transform = buildTranslationGpuTransformParams({
        ...params,
        dx: 0,
        dy: 0,
        previousDx: 0,
        previousDy: 0,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform) return null;

      const baseTiles = resolveTileCoordsForRectWithFallback(
        params.baseDirtyRect,
        width,
        height,
        GPU_TILE_SIZE
      );
      const session: MoveGpuPreviewSession = {
        sessionId: params.sessionId,
        sourceId: params.sourceId,
        layerId: params.layerId,
        sourceCanvas: params.sourceCanvas,
        baseLayerCanvas: params.baseLayerCanvas,
        restoreLayerCanvas: params.restoreLayerCanvas,
        baseTiles,
        sourceBounds: params.sourceBounds,
        previousDx: 0,
        previousDy: 0,
        transform,
      };

      try {
        gpuRenderer.syncLayerTilesFromCanvas(params.layerId, params.baseLayerCanvas, baseTiles);
        logMoveSelectionPerfDiag('base-upload', {
          sessionId: params.sessionId,
          bytes: baseTiles.length * GPU_TILE_SIZE * GPU_TILE_SIZE * 4,
        });
        if (!renderTransform(session, transform)) {
          restoreSessionLayer(session);
          gpuRenderer.releaseTransformSources([session.sourceId]);
          return null;
        }
        logMoveSelectionPerfDiag('source-upload', {
          sessionId: params.sessionId,
          bytes: params.sourceCanvas.width * params.sourceCanvas.height * 4,
        });
        activeSessionRef.current = session;
        return { sessionId: params.sessionId, sourceId: params.sourceId };
      } catch (error: unknown) {
        restoreSessionLayer(session);
        gpuRenderer.releaseTransformSources([session.sourceId]);
        const contextualError = new Error(
          `Failed to prepare GPU move preview ${params.sessionId} for layer ${params.layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        throw contextualError;
      }
    },
    [gpuDisplayActive, gpuRendererRef, height, renderTransform, restoreSessionLayer, width]
  );

  const renderMoveSelectionGpuPreview = useCallback(
    (params: RenderMoveSelectionGpuPreviewParams): boolean => {
      const session = activeSessionRef.current;
      if (!gpuDisplayActive || !session || session.sessionId !== params.sessionId) return false;
      const transform = buildTranslationGpuTransformParams({
        layerId: session.layerId,
        sourceId: session.sourceId,
        sourceCanvas: session.sourceCanvas,
        baseLayerCanvas: session.baseLayerCanvas,
        sourceBounds: session.sourceBounds,
        dx: params.dx,
        dy: params.dy,
        previousDx: session.previousDx,
        previousDy: session.previousDy,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform || !renderTransform(session, transform)) return false;
      session.previousDx = params.dx;
      session.previousDy = params.dy;
      session.transform = transform;
      return true;
    },
    [gpuDisplayActive, height, renderTransform, width]
  );

  const clearMoveSelectionGpuPreview = useCallback(
    (sourceIds?: readonly string[], reason: string = 'unspecified'): void => {
      const session = activeSessionRef.current;
      const ids = sourceIds ?? (session ? [session.sourceId] : []);
      const clearsActiveSession =
        session !== null && (sourceIds === undefined || ids.includes(session.sourceId));
      if (clearsActiveSession && reason !== 'commit-success') {
        restoreSessionLayer(session);
      }
      if (ids.length > 0) {
        gpuRendererRef.current?.releaseTransformSources(ids);
      }
      if (clearsActiveSession) {
        activeSessionRef.current = null;
      }
    },
    [gpuRendererRef, restoreSessionLayer]
  );

  return {
    prepareMoveSelectionGpuPreview,
    renderMoveSelectionGpuPreview,
    clearMoveSelectionGpuPreview,
    activeGpuMovePreviewRef: activeSessionRef,
  };
}
