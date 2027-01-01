import { documentTarget, requireDocumentRecovery } from '@/document/transactions';
import { useCallback, useRef, type MutableRefObject, type RefObject } from 'react';
import type {
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeHistoryStore,
  GpuTransformRenderParams,
} from '@/gpu';
import type { TileCoord } from '@/gpu/layers/GpuLayerStore';
import { createHistoryEntryId } from '@/stores/history';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import type { Rect } from '@/utils/strokeBuffer';

import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TransformBounds } from '@/types/transform';
import type { TilingPreviewLayout } from '../tilingPreview';
import {
  buildMoveGpuInitialPlacementTransform,
  buildMoveGpuTranslationTransform,
} from '../moveTool/gpuTranslationTransform';
import { isMoveSelectionPerfDiagEnabled, logMoveSelectionPerfDiag } from '../moveSelectionPerfDiag';
import { GPU_TILE_SIZE } from './shared';
import {
  anchorGpuMoveInitialPlacement,
  commitGpuMoveInitialPlacement,
  computeGpuMoveSessionDirtyRect,
} from './gpuMoveInitialPlacement';
import {
  syncSelectionMaskSnapshotToGpu,
  syncStoreSelectionMaskToGpu,
} from './useCanvasGpuSelectionSync';
import { syncLayerCanvasToGpu } from './syncLayerToGpu';

interface MoveGpuPreviewSession {
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  selectionMask: ImageData;
  selectionMaskBounds: Rect;
  maskGeneration?: number;
  sourceBounds: TransformBounds;
  previousDx: number;
  previousDy: number;
  transform: GpuTransformRenderParams;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
  initialPlacementCommitted: boolean;
}

export interface PrepareMoveSelectionGpuPreviewParams {
  stagePlacement?: (place: () => void) => void;
  sessionId: string;
  sourceId: string;
  layerId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  baseLayerCanvas?: HTMLCanvasElement;
  selectionMask: ImageData;
  initialPlacementSelectionMask?: ImageData | null;
  reuseSourceId?: string | null;
  initialDx?: number;
  initialDy?: number;
  historyEntryId?: string | null;
  historySnapshotMode?: 'gpu' | 'cpu';
  cpuBeforeImage?: ImageData | null;
  reuseSourceHasActiveHistory?: boolean;
}

export interface RenderMoveSelectionGpuPreviewParams {
  sessionId: string;
  dx: number;
  dy: number;
}

export interface PrepareMoveSelectionGpuPreviewResult {
  sessionId: string;
  sourceId: string;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
}

export interface AnchorMoveSelectionGpuParams extends RenderMoveSelectionGpuPreviewParams {
  entryId: string;
  captureHistory?: boolean;
}

export interface DiscardMoveSelectionGpuCommitResult {
  rolledBack: boolean;
}

export interface AnchorMoveSelectionGpuResult {
  entryId: string;
  committedTiles: TileCoord[];
}

function isGpuMoveHistoryEntryActive(
  historyStore: GpuStrokeHistoryStore,
  entryId: string,
  layerId: string
): boolean {
  const maybeStore = historyStore as GpuStrokeHistoryStore & {
    hasActiveStroke?: (entryId: string, layerId?: string) => boolean;
  };
  return maybeStore.hasActiveStroke?.(entryId, layerId) ?? true;
}

function estimateMoveSessionHistoryBytes(
  historyStore: GpuStrokeHistoryStore,
  dirtyRect: Rect | null | undefined
): number {
  const bytesPerTileSnapshot = historyStore.getBytesPerTileSnapshot();
  if (!dirtyRect) return bytesPerTileSnapshot * 2;
  const leftTile = Math.floor(Math.max(0, dirtyRect.left) / GPU_TILE_SIZE);
  const topTile = Math.floor(Math.max(0, dirtyRect.top) / GPU_TILE_SIZE);
  const rightTile = Math.ceil(Math.max(0, dirtyRect.right) / GPU_TILE_SIZE);
  const bottomTile = Math.ceil(Math.max(0, dirtyRect.bottom) / GPU_TILE_SIZE);
  return (
    Math.max(1, rightTile - leftTile) * Math.max(1, bottomTile - topTile) * bytesPerTileSnapshot * 2
  );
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
  hasPendingGpuCpuSyncTiles?: (layerId: string) => boolean;
  schedulePendingGpuCpuSync: (layerId: string) => void;
  resolveGpuTilingPreviewEnabled: () => boolean;
  tilingPreviewLayout: TilingPreviewLayout;
}

function bindMoveMask(renderer: GpuCanvasRenderer, session: MoveGpuPreviewSession) {
  const { selectionMask: mask, sourceBounds: b } = session;
  const local = mask.width === b.width && mask.height === b.height;
  syncSelectionMaskSnapshotToGpu(
    renderer,
    mask,
    local
      ? { left: 0, top: 0, right: mask.width, bottom: mask.height }
      : session.selectionMaskBounds
  );
  session.maskGeneration = renderer.getSelectionGeneration?.();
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
  hasPendingGpuCpuSyncTiles,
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
        if (layer.id === activeLayerId || hasPendingGpuCpuSyncTiles?.(layer.id)) continue;
        const sourceLayer = layerRenderer.getLayer(layer.id);
        if (!sourceLayer) continue;
        syncLayerCanvasToGpu(gpuRenderer, sourceLayer, layer.revision, layer.id);
      }
      return true;
    },
    [gpuRendererRef, layerRendererRef, hasPendingGpuCpuSyncTiles]
  );

  const renderTransform = useCallback(
    (session: MoveGpuPreviewSession, transform: GpuTransformRenderParams): boolean => {
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return false;
      const visibleLayers = getVisibleGpuRenderableLayers();
      if (!syncNonActiveLayers(session.layerId, visibleLayers)) return false;
      if (session.maskGeneration !== gpuRenderer.getSelectionGeneration?.())
        bindMoveMask(gpuRenderer, session);
      gpuRenderer.renderLayerStackFrameWithTransformPreview({
        layers: visibleLayers,
        activeLayerId: session.layerId,
        transforms: [transform],
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        tilingPreviewLayout,
      });
      logMoveSelectionPerfDiag('present-frame', {
        path: 'gpu',
        hasOverlayTransform: true,
        floatingSessionActive: false,
        floatingSessionStatus: null,
        source: 'active-gpu-translation',
        sessionId: session.sessionId,
        layerId: session.layerId,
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

  const discardMoveSelectionGpuCommit = useCallback(
    (entryId: string): DiscardMoveSelectionGpuCommitResult => {
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (!historyStore || !gpuRenderer) return { rolledBack: false };
      const rollback =
        historyStore.applyActiveStroke(entryId, 'undo') ?? historyStore.apply(entryId, 'undo');
      let rolledBack = false;
      if (rollback) {
        const appliedTiles = gpuRenderer.applyHistoryTiles({
          layerId: rollback.layerId,
          tiles: rollback.tiles,
        });
        rolledBack = appliedTiles.length > 0 && appliedTiles.length === rollback.tiles.length;
        trackPendingGpuCpuSyncTiles(rollback.layerId, appliedTiles);
        schedulePendingGpuCpuSync(rollback.layerId);
      }
      historyStore.discardStroke(entryId);
      return { rolledBack };
    },
    [
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
    ]
  );

  const prepareMoveSelectionGpuPreview = useCallback(
    async (
      params: PrepareMoveSelectionGpuPreviewParams
    ): Promise<PrepareMoveSelectionGpuPreviewResult | null> => {
      if (!gpuDisplayActive) return null;
      const gpuRenderer = gpuRendererRef.current;
      const historyStore = gpuStrokeHistoryStoreRef.current;
      if (!gpuRenderer || !historyStore) return null;
      const initialDx = params.initialDx ?? 0;
      const initialDy = params.initialDy ?? 0;
      if (!Number.isFinite(initialDx) || !Number.isFinite(initialDy)) return null;
      const transform = buildMoveGpuTranslationTransform({
        layerId: params.layerId,
        sourceId: params.sourceId,
        sourceCanvas: params.sourceCanvas,
        sourceBounds: params.sourceBounds,
        dx: initialDx,
        dy: initialDy,
        previousDx: initialDx,
        previousDy: initialDy,
        canvasWidth: width,
        canvasHeight: height,
      });
      const initialPlacementTransform = buildMoveGpuInitialPlacementTransform({
        layerId: params.layerId,
        sourceId: params.sourceId,
        sourceCanvas: params.sourceCanvas,
        sourceBounds: params.sourceBounds,
        dx: initialDx,
        dy: initialDy,
        previousDx: initialDx,
        previousDy: initialDy,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform || !initialPlacementTransform) return null;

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
        transform,
        historyEntryId: params.historyEntryId ?? null,
        historySnapshotMode: params.historySnapshotMode ?? 'gpu',
        cpuBeforeImage: params.cpuBeforeImage ?? null,
        initialPlacementCommitted: Boolean(params.reuseSourceId),
      };

      const entryId = params.historyEntryId ?? createHistoryEntryId('move');
      const shouldCutInitialHole = !params.reuseSourceId;
      let beganHistoryEntry = false;
      const origin = documentTarget();
      let placementAttempted = false;
      try {
        const activeLayerHasPendingGpuCpuSync =
          hasPendingGpuCpuSyncTiles?.(params.layerId) ?? false;
        const reuseSourceHasActiveHistory =
          params.reuseSourceHasActiveHistory === true ||
          isGpuMoveHistoryEntryActive(historyStore, entryId, params.layerId);
        const shouldSyncActiveLayerFromBase =
          params.baseLayerCanvas &&
          !activeLayerHasPendingGpuCpuSync &&
          (shouldCutInitialHole || !reuseSourceHasActiveHistory);

        if (params.baseLayerCanvas) {
          const activeLayer = getVisibleGpuRenderableLayers().find(
            (layer) => layer.id === params.layerId
          );
          if (activeLayer && shouldSyncActiveLayerFromBase) {
            gpuRenderer.syncLayerFromCanvas(
              params.layerId,
              params.baseLayerCanvas,
              activeLayer.revision
            );
          }
        }
        bindMoveMask(gpuRenderer, session);
        logMoveSelectionPerfDiag('gpu-preview-mask-mode', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          mode: 'source-local',
          maskWidth: session.selectionMask.width,
          maskHeight: session.selectionMask.height,
          sourceBounds: session.sourceBounds,
        });

        if (shouldCutInitialHole) {
          const initialPlacementSelectionMask = params.initialPlacementSelectionMask;
          if (!initialPlacementSelectionMask) {
            syncStoreSelectionMaskToGpu(gpuRenderer);
            return null;
          }
          const expectedBytes = estimateMoveSessionHistoryBytes(
            historyStore,
            initialPlacementTransform.dirtyRect
          );
          const statsBeforeBegin = historyStore.getStats();
          const snapshotMode = historyStore.beginStroke(entryId, session.layerId, {
            expectedBytes,
          });
          session.historySnapshotMode = snapshotMode;
          if (snapshotMode === 'gpu') {
            beganHistoryEntry = true;
          } else {
            console.warn('[move-diag] GPU move history entered CPU mode; using CPU snapshot', {
              sessionId: session.sessionId,
              layerId: session.layerId,
              expectedBytes,
              stats: statsBeforeBegin,
            });
            const cpuBeforeImage =
              layerRendererRef.current?.getLayerImageData(session.layerId) ?? null;
            if (!cpuBeforeImage) {
              console.warn('[move-diag] GPU move history entered CPU mode without CPU snapshot', {
                sessionId: session.sessionId,
                layerId: session.layerId,
              });
              syncStoreSelectionMaskToGpu(gpuRenderer);
              return null;
            }
            session.cpuBeforeImage = cpuBeforeImage;
          }
          syncSelectionMaskSnapshotToGpu(
            gpuRenderer,
            initialPlacementSelectionMask,
            session.selectionMaskBounds
          );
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
            if (beganHistoryEntry) historyStore.discardStroke(entryId);
            gpuRenderer.releaseTransformSources([session.sourceId]);
            syncStoreSelectionMaskToGpu(gpuRenderer);
            return null;
          }
          const place = () => {
            placementAttempted = true;
            const committedTiles = commitGpuMoveInitialPlacement({
              gpuRenderer,
              historyStore,
              layerId: session.layerId,
              transform: initialPlacementTransform,
              entryId,
              captureHistory: session.historySnapshotMode === 'gpu',
            });
            if (!committedTiles.length) return;
            trackCanvasDirtyTiles(session.layerId, committedTiles, GPU_TILE_SIZE);
            trackPendingGpuCpuSyncTiles(session.layerId, committedTiles);
            session.historyEntryId = entryId;
            session.initialPlacementCommitted = true;
          };
          if (params.stagePlacement) params.stagePlacement(place);
          else place();
          if (!session.initialPlacementCommitted) {
            if (placementAttempted) throw Error('EMPTY_MOVE_PLACEMENT');
            if (beganHistoryEntry) historyStore.discardStroke(entryId);
            gpuRenderer.releaseTransformSources([session.sourceId]);
            syncStoreSelectionMaskToGpu(gpuRenderer);
            return null;
          }
          bindMoveMask(gpuRenderer, session);
        }

        if (!renderTransform(session, transform)) {
          if (shouldCutInitialHole) throw Error('INITIAL_MOVE_RENDER_FAILED');
          syncStoreSelectionMaskToGpu(gpuRenderer);
          return null;
        }
        logMoveSelectionPerfDiag('source-upload', {
          sessionId: params.sessionId,
          bytes: 0,
          source: 'gpu-authoritative-copy',
        });
        activeSessionRef.current = session;
        return {
          sessionId: params.sessionId,
          sourceId: params.sourceId,
          historyEntryId: session.historyEntryId,
          historySnapshotMode: session.historySnapshotMode,
          cpuBeforeImage: session.cpuBeforeImage,
        };
      } catch (error: unknown) {
        if (placementAttempted) {
          let restored = false;
          try {
            if (beganHistoryEntry) restored = discardMoveSelectionGpuCommit(entryId).rolledBack;
          } catch (rollbackError) {
            console.error('[Move] Initial placement rollback failed', rollbackError);
          } finally {
            if (!restored) requireDocumentRecovery(origin);
          }
        } else if (beganHistoryEntry) historyStore.discardStroke(entryId);
        if (shouldCutInitialHole) {
          gpuRenderer.releaseTransformSources([session.sourceId]);
        }
        syncStoreSelectionMaskToGpu(gpuRenderer);
        const contextualError = new Error(
          `Failed to prepare GPU move preview ${params.sessionId} for layer ${params.layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        throw contextualError;
      }
    },
    [
      gpuDisplayActive,
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      getVisibleGpuRenderableLayers,
      hasPendingGpuCpuSyncTiles,
      height,
      layerRendererRef,
      discardMoveSelectionGpuCommit,
      renderTransform,
      trackPendingGpuCpuSyncTiles,
      width,
    ]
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

  const anchorMoveSelectionGpu = useCallback(
    (params: AnchorMoveSelectionGpuParams): AnchorMoveSelectionGpuResult | null => {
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
        return null;
      }
      const dirtyRect = computeGpuMoveSessionDirtyRect({
        sourceBounds: session.sourceBounds,
        dx: params.dx,
        dy: params.dy,
        width,
        height,
      });
      const transform = buildMoveGpuTranslationTransform({
        layerId: session.layerId,
        sourceId: session.sourceId,
        sourceCanvas: session.sourceCanvas,
        sourceBounds: session.sourceBounds,
        dx: params.dx,
        dy: params.dy,
        previousDx: params.dx,
        previousDy: params.dy,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!transform || !dirtyRect) return null;
      if (isMoveSelectionPerfDiagEnabled()) {
        console.info('[move-diag] anchor branch', {
          mode: 'source-local',
          dx: params.dx,
          dy: params.dy,
        });
      }
      try {
        bindMoveMask(gpuRenderer, session);
        const committedTiles = anchorGpuMoveInitialPlacement({
          gpuRenderer,
          historyStore,
          layerId: session.layerId,
          transform: { ...transform, dirtyRect },
          entryId: params.entryId,
          captureHistory: params.captureHistory !== false && session.historySnapshotMode === 'gpu',
        });
        if (committedTiles.length === 0) return null;
        trackCanvasDirtyTiles(session.layerId, committedTiles, GPU_TILE_SIZE);
        trackPendingGpuCpuSyncTiles(session.layerId, committedTiles);
        schedulePendingGpuCpuSync(session.layerId);
        session.transform = transform;
        session.historyEntryId = params.entryId;
        return { entryId: params.entryId, committedTiles };
      } catch (error: unknown) {
        const contextualError = new Error(
          `Failed to anchor GPU move ${session.sessionId} for layer ${session.layerId}`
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
        syncStoreSelectionMaskToGpu(gpuRendererRef.current);
      }
    },
    [gpuRendererRef]
  );

  return {
    prepareMoveSelectionGpuPreview,
    renderMoveSelectionGpuPreview,
    anchorMoveSelectionGpu,
    discardMoveSelectionGpuCommit,

    clearMoveSelectionGpuPreview,
    activeGpuMovePreviewRef: activeSessionRef,
  };
}
