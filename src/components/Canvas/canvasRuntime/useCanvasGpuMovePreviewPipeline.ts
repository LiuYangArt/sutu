import { useCallback, useRef, type MutableRefObject, type RefObject } from 'react';
import type {
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeHistoryStore,
  GpuStrokeHistoryTileSnapshot,
  GpuTransformRenderParams,
} from '@/gpu';
import type { TileCoord } from '@/gpu/layers/GpuLayerStore';
import { createHistoryEntryId } from '@/stores/history';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import type { Rect } from '@/utils/strokeBuffer';

import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TransformBounds } from '@/types/transform';
import type { TilingPreviewLayout } from '../tilingPreview';
import { buildMoveGpuTranslationTransform } from '../moveTool/gpuTranslationTransform';
import { isMoveSelectionPerfDiagEnabled, logMoveSelectionPerfDiag } from '../moveSelectionPerfDiag';
import { GPU_TILE_SIZE } from './shared';
import { commitGpuMoveInitialPlacement, commitGpuMoveReposition } from './gpuMoveRepositionCommit';

interface MoveGpuPreviewSession {
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  selectionMask: ImageData;
  selectionMaskBounds: Rect;

  sourceBounds: TransformBounds;
  previousDx: number;
  previousDy: number;
  reusedTransformSource: boolean;
  transform: GpuTransformRenderParams;
}

export interface PrepareMoveSelectionGpuPreviewParams {
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  baseLayerCanvas?: HTMLCanvasElement;
  restoreLayerCanvas?: HTMLCanvasElement;
  selectionMask: ImageData;
  baseDirtyRect?: Rect | null;
  reuseSourceId?: string | null;
  initialDx?: number;
  initialDy?: number;
}

export interface RenderMoveSelectionGpuPreviewParams {
  sessionId: string;
  dx: number;
  dy: number;
}

export type GpuMoveSelectionTileSnapshot = GpuStrokeHistoryTileSnapshot;

export interface CommitMoveSelectionGpuParams extends RenderMoveSelectionGpuPreviewParams {
  previousDestBeforeTiles?: GpuMoveSelectionTileSnapshot | null;
}

export interface CommitMoveSelectionGpuResult {
  entryId: string;
  committedTiles: TileCoord[];
  destBeforeTiles: GpuStrokeHistoryTileSnapshot;
}

interface UseCanvasGpuMovePreviewPipelineParams {
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  gpuCanvasClearedForCpuRef: MutableRefObject<boolean>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuStrokeHistoryStoreRef: RefObject<GpuStrokeHistoryStore | null>;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  trackPendingGpuCpuSyncTiles: (layerId: string, tiles: TileCoord[]) => void;
  schedulePendingGpuCpuSync: (layerId: string) => void;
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
  gpuStrokeHistoryStoreRef,
  getVisibleGpuRenderableLayers,
  trackPendingGpuCpuSyncTiles,
  schedulePendingGpuCpuSync,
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

  const prepareMoveSelectionGpuPreview = useCallback(
    (
      params: PrepareMoveSelectionGpuPreviewParams
    ): { sessionId: string; sourceId: string } | null => {
      if (!gpuDisplayActive) return null;
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return null;
      const initialDx = params.initialDx ?? 0;
      const initialDy = params.initialDy ?? 0;
      if (!Number.isFinite(initialDx) || !Number.isFinite(initialDy)) return null;
      const transform = buildMoveGpuTranslationTransform({
        layerId: params.layerId,
        sourceId: params.sourceId,
        sourceCanvas: params.sourceCanvas,
        sourceBounds: params.sourceBounds,
        reuseSourceId: params.reuseSourceId,
        dx: initialDx,
        dy: initialDy,
        previousDx: initialDx,
        previousDy: initialDy,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform) return null;

      const session: MoveGpuPreviewSession = {
        sessionId: params.sessionId,
        sourceId: params.sourceId,
        layerId: params.layerId,
        sourceCanvas: params.sourceCanvas,
        selectionMask: params.selectionMask,
        selectionMaskBounds: {
          left: params.sourceBounds.x,
          top: params.sourceBounds.y,
          right: params.sourceBounds.x + params.sourceBounds.width,
          bottom: params.sourceBounds.y + params.sourceBounds.height,
        },
        sourceBounds: params.sourceBounds,
        previousDx: initialDx,
        previousDy: initialDy,
        reusedTransformSource: Boolean(params.reuseSourceId),
        transform,
      };

      try {
        gpuRenderer.setSelectionMask(session.selectionMask);

        if (!params.reuseSourceId) {
          const captured = gpuRenderer.captureLayerTransformSource({
            sourceId: params.sourceId,
            layerId: params.layerId,
            bounds: {
              left: params.sourceBounds.x,
              top: params.sourceBounds.y,
              right: params.sourceBounds.x + params.sourceBounds.width,
              bottom: params.sourceBounds.y + params.sourceBounds.height,
            },
          });
          if (!captured) {
            gpuRenderer.releaseTransformSources([session.sourceId]);
            gpuRenderer.setSelectionMask(null);
            return null;
          }
        }
        if (!renderTransform(session, transform)) {
          if (!params.reuseSourceId) {
            gpuRenderer.releaseTransformSources([session.sourceId]);
          }
          gpuRenderer.setSelectionMask(null);
          return null;
        }
        logMoveSelectionPerfDiag('source-upload', {
          sessionId: params.sessionId,
          bytes: 0,
          source: 'gpu-authoritative-copy',
        });
        activeSessionRef.current = session;
        return { sessionId: params.sessionId, sourceId: params.sourceId };
      } catch (error: unknown) {
        if (!params.reuseSourceId) {
          gpuRenderer.releaseTransformSources([session.sourceId]);
        }
        gpuRenderer.setSelectionMask(null);
        const contextualError = new Error(
          `Failed to prepare GPU move preview ${params.sessionId} for layer ${params.layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        throw contextualError;
      }
    },
    [gpuDisplayActive, gpuRendererRef, height, renderTransform, width]
  );

  const renderMoveSelectionGpuPreview = useCallback(
    (params: RenderMoveSelectionGpuPreviewParams): boolean => {
      const session = activeSessionRef.current;
      if (!gpuDisplayActive || !session || session.sessionId !== params.sessionId) return false;
      const transform = buildMoveGpuTranslationTransform({
        layerId: session.layerId,
        sourceId: session.sourceId,
        sourceCanvas: session.sourceCanvas,
        sourceBounds: session.sourceBounds,
        reuseSourceId: session.reusedTransformSource ? session.sourceId : null,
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

  const commitMoveSelectionGpu = useCallback(
    (params: CommitMoveSelectionGpuParams): CommitMoveSelectionGpuResult | null => {
      const session = activeSessionRef.current;
      const gpuRenderer = gpuRendererRef.current;
      const historyStore = gpuStrokeHistoryStoreRef.current;
      if (
        !gpuDisplayActive ||
        !session ||
        session.sessionId !== params.sessionId ||
        !gpuRenderer ||
        !historyStore
      ) {
        console.warn('[move-diag] commit abort: session/renderer unavailable', {
          gpuDisplayActive,
          hasSession: Boolean(session),
          sessionMatch: session?.sessionId === params.sessionId,
        });
        return null;
      }
      const transform = buildMoveGpuTranslationTransform({
        layerId: session.layerId,
        sourceId: session.sourceId,
        sourceCanvas: session.sourceCanvas,
        sourceBounds: session.sourceBounds,
        reuseSourceId: session.reusedTransformSource ? session.sourceId : null,
        dx: params.dx,
        dy: params.dy,
        previousDx: session.previousDx,
        previousDy: session.previousDy,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform) {
        console.warn('[move-diag] commit abort: transform build failed');
        return null;
      }
      const entryId = createHistoryEntryId('move');
      if (historyStore.beginStroke(entryId, session.layerId) !== 'gpu') {
        console.warn('[move-diag] commit abort: main entry beginStroke!=gpu (budget)', {
          stats: historyStore.getStats(),
        });
        return null;
      }
      if (isMoveSelectionPerfDiagEnabled()) {
        console.info('[move-diag] commit branch', {
          reposition: Boolean(params.previousDestBeforeTiles),
          reused: session.reusedTransformSource,
          dx: params.dx,
          dy: params.dy,
        });
      }
      try {
        gpuRenderer.setSelectionMask(session.selectionMask);

        const commitResult = params.previousDestBeforeTiles
          ? commitGpuMoveReposition({
              gpuRenderer,
              historyStore,
              layerId: session.layerId,
              transform,
              entryId,
              previousDestBeforeTiles: params.previousDestBeforeTiles,
              width,
              height,
            })
          : commitGpuMoveInitialPlacement({
              gpuRenderer,
              historyStore,
              layerId: session.layerId,
              transform,
              entryId,
              width,
              height,
            });
        if (!commitResult || commitResult.committedTiles.length === 0) {
          console.warn('[move-diag] commit abort: commit produced no tiles', {
            reposition: Boolean(params.previousDestBeforeTiles),
            reused: session.reusedTransformSource,
            hadResult: Boolean(commitResult),
          });
          if (commitResult?.destBeforeTiles) {
            historyStore.destroyTileSnapshot(commitResult.destBeforeTiles);
          }
          historyStore.discardStroke(entryId);
          return null;
        }
        historyStore.finalizeStroke(entryId);
        trackCanvasDirtyTiles(session.layerId, commitResult.committedTiles, GPU_TILE_SIZE);
        trackPendingGpuCpuSyncTiles(session.layerId, commitResult.committedTiles);
        schedulePendingGpuCpuSync(session.layerId);
        session.transform = transform;
        return {
          entryId,
          committedTiles: commitResult.committedTiles,
          destBeforeTiles: commitResult.destBeforeTiles,
        };
      } catch (error: unknown) {
        if (params.previousDestBeforeTiles) {
          historyStore.destroyTileSnapshot(params.previousDestBeforeTiles);
        }
        historyStore.discardStroke(entryId);
        const contextualError = new Error(
          `Failed to commit GPU move ${session.sessionId} for layer ${session.layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        throw contextualError;
      }
    },
    [
      gpuDisplayActive,
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      height,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
      width,
    ]
  );
  const destroyMoveSelectionTileSnapshot = useCallback(
    (snapshot: GpuStrokeHistoryTileSnapshot): void => {
      gpuStrokeHistoryStoreRef.current?.destroyTileSnapshot(snapshot);
    },
    [gpuStrokeHistoryStoreRef]
  );
  const discardMoveSelectionGpuCommit = useCallback(
    (entryId: string): void => {
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (!historyStore || !gpuRenderer) return;
      const rollback = historyStore.apply(entryId, 'undo');
      if (rollback) {
        const appliedTiles = gpuRenderer.applyHistoryTiles({
          layerId: rollback.layerId,
          tiles: rollback.tiles,
        });
        trackPendingGpuCpuSyncTiles(rollback.layerId, appliedTiles);
        schedulePendingGpuCpuSync(rollback.layerId);
      }
      historyStore.discardStroke(entryId);
    },
    [
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
    ]
  );
  const clearMoveSelectionGpuPreview = useCallback(
    (sourceIds?: readonly string[], _reason: string = 'unspecified'): void => {
      const session = activeSessionRef.current;
      const ids = sourceIds ?? (session ? [session.sourceId] : []);
      const clearsActiveSession =
        session !== null && (sourceIds === undefined || ids.includes(session.sourceId));

      if (ids.length > 0) {
        gpuRendererRef.current?.releaseTransformSources(ids);
      }
      if (clearsActiveSession) {
        activeSessionRef.current = null;
        gpuRendererRef.current?.setSelectionMask(null);
      }
    },
    [gpuRendererRef]
  );

  return {
    prepareMoveSelectionGpuPreview,
    renderMoveSelectionGpuPreview,
    commitMoveSelectionGpu,
    discardMoveSelectionGpuCommit,
    clearMoveSelectionGpuPreview,
    destroyMoveSelectionTileSnapshot,
    activeGpuMovePreviewRef: activeSessionRef,
  };
}
