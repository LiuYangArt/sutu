import { useCallback, type MutableRefObject, type RefObject } from 'react';
import { useSelectionStore } from '@/stores/selection';
import type { Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
} from '@/gpu';
import type {
  ApplyGpuSelectionFillToActiveLayerParams,
  ApplyGradientToActiveLayerParams,
} from '../useLayerOperations';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import { GPU_TILE_SIZE } from './shared';
import {
  selectionBoundsToRect,
  syncSelectionMaskSnapshotToGpu,
  syncStoreSelectionMaskToGpu,
} from './useCanvasGpuSelectionSync';
import { getAllocatedOrFilledLayerCanvas, syncLayerCanvasToGpu } from './syncLayerToGpu';
import {
  toGpuGradientRenderParams,
  type ActiveGpuGradientPreview,
} from './useCanvasGradientRuntime';

interface CapturedStrokeHistoryMeta {
  layerId: string;
  entryId: string;
  snapshotMode: 'cpu' | 'gpu';
}

interface UseCanvasGpuFillAndGradientCommitParams {
  layers: Layer[];
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuStrokeHistoryStoreRef: RefObject<GpuStrokeHistoryStore | null>;
  gpuCommitCoordinatorRef: RefObject<GpuStrokeCommitCoordinator | null>;
  activeGpuGradientPreviewRef?: MutableRefObject<ActiveGpuGradientPreview | null>;
  hasPendingGpuCpuSyncTiles?: (layerId: string) => boolean;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  syncGpuLayerTilesToCpu: (
    layerId: string,
    tiles: Array<{ x: number; y: number }>
  ) => Promise<boolean>;
  trackPendingGpuCpuSyncTiles: (layerId: string, tiles: Array<{ x: number; y: number }>) => void;
  schedulePendingGpuCpuSync: (layerId: string) => void;
  onBeforeCanvasMutation?: () => void;
  captureBeforeImage: (
    preferGpuHistory?: boolean,
    captureCpuBackupForGpu?: boolean,
    cpuEntryIdPrefix?: string
  ) => Promise<void>;
  getCapturedStrokeHistoryMeta: () => CapturedStrokeHistoryMeta | null;
  discardCapturedStrokeHistory: () => void;
  saveStrokeToHistory: () => void;
  updateThumbnail: (layerId: string) => void;
  compositeAndRender: () => void;
  clearPendingGpuHistoryEntry: () => void;
}

export function useCanvasGpuFillAndGradientCommit({
  layers,
  gpuRendererRef,
  layerRendererRef,
  gpuStrokeHistoryStoreRef,
  gpuCommitCoordinatorRef,
  activeGpuGradientPreviewRef,
  hasPendingGpuCpuSyncTiles,
  getVisibleGpuRenderableLayers,
  syncGpuLayerTilesToCpu,
  trackPendingGpuCpuSyncTiles,
  schedulePendingGpuCpuSync,
  onBeforeCanvasMutation,
  captureBeforeImage,
  getCapturedStrokeHistoryMeta,
  discardCapturedStrokeHistory,
  saveStrokeToHistory,
  updateThumbnail,
  compositeAndRender,
  clearPendingGpuHistoryEntry,
}: UseCanvasGpuFillAndGradientCommitParams) {
  const commitSelectionFillGpu = useCallback(
    async (params: ApplyGpuSelectionFillToActiveLayerParams): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      const fail = (message: string, extra?: Record<string, unknown>): false => {
        if (extra) {
          console.warn(`[SelectionAutoFillGpu] ${message}`, extra);
        } else {
          console.warn(`[SelectionAutoFillGpu] ${message}`);
        }
        return false;
      };
      if (!gpuRenderer || !renderer) return fail('GPU renderer unavailable');
      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return fail('target layer is not editable', {
          layerId: params.layerId,
          layerLocked: layerState?.locked ?? null,
          layerVisible: layerState?.visible ?? null,
        });
      }
      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) {
        return fail('selection mask is still pending', {
          layerId: params.layerId,
        });
      }
      if (!selectionState.hasSelection || !selectionState.selectionMask) {
        return fail('selection mask is missing', {
          layerId: params.layerId,
          hasSelection: selectionState.hasSelection,
        });
      }
      const layer = renderer.getLayer(params.layerId);
      if (!layer) {
        return fail('target layer missing in renderer', {
          layerId: params.layerId,
        });
      }
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const historyEntryId =
        params.historyMeta?.snapshotMode === 'gpu' ? params.historyMeta.entryId : null;
      let shouldFinalizeHistory = false;
      const finalizeHistory = () => {
        if (shouldFinalizeHistory && historyStore && historyEntryId) {
          historyStore.finalizeStroke(historyEntryId);
        }
      };
      try {
        // Ensure this commit uses the exact selection snapshot passed from commit workflow.
        syncSelectionMaskSnapshotToGpu(
          gpuRenderer,
          params.selectionMask,
          selectionState.selectionMask === params.selectionMask
            ? selectionBoundsToRect(selectionState.bounds)
            : params.dirtyRect
        );
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          syncLayerCanvasToGpu(gpuRenderer, sourceLayer, visibleLayer.revision, visibleLayer.id);
        }
        const committedTiles = gpuRenderer.commitSelectionFill({
          layerId: params.layerId,
          fill: {
            color: params.color,
            opacity: params.opacity,
            dirtyRect: params.dirtyRect,
          },
          baseLayerCanvas: getAllocatedOrFilledLayerCanvas(layer),
          historyCapture:
            historyStore && historyEntryId
              ? {
                  entryId: historyEntryId,
                  store: historyStore,
                }
              : undefined,
        });
        if (committedTiles.length === 0) {
          return fail('no tiles committed', {
            layerId: params.layerId,
            dirtyRect: params.dirtyRect,
          });
        }
        shouldFinalizeHistory = true;
        trackCanvasDirtyTiles(params.layerId, committedTiles, GPU_TILE_SIZE);
        // Selection auto-fill needs immediate CPU canvas coherence for composite/thumbnail/history UX.
        // Always read back committed tiles here to avoid stale CPU data clobbering GPU results.
        const synced = await syncGpuLayerTilesToCpu(params.layerId, committedTiles);
        if (!synced) {
          return fail('readback sync failed after commit', {
            layerId: params.layerId,
            committedTileCount: committedTiles.length,
          });
        }
        return true;
      } catch (error) {
        return fail('Failed to commit GPU selection fill', {
          layerId: params.layerId,
          error,
        });
      } finally {
        finalizeHistory();
        syncStoreSelectionMaskToGpu(gpuRenderer);
      }
    },
    [
      getVisibleGpuRenderableLayers,
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      layerRendererRef,
      layers,
      syncGpuLayerTilesToCpu,
    ]
  );

  const commitGradientGpu = useCallback(
    async (
      params: ApplyGradientToActiveLayerParams & { layerId: string; dirtyRect: Rect | null }
    ): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;
      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) return false;
      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) return false;
      if (selectionState.hasSelection && !selectionState.selectionMask) return false;
      const layer = renderer.getLayer(params.layerId);
      if (!layer) return false;
      onBeforeCanvasMutation?.();
      await captureBeforeImage(true, true);
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const capturedHistoryMeta = getCapturedStrokeHistoryMeta();
      if (!capturedHistoryMeta || capturedHistoryMeta.layerId !== params.layerId) {
        discardCapturedStrokeHistory();
        return false;
      }
      const historyEntryId =
        capturedHistoryMeta.snapshotMode === 'gpu' ? capturedHistoryMeta.entryId : null;
      const readbackMode = gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
      let shouldFinalizeHistory = false;
      const finalizeHistory = () => {
        if (shouldFinalizeHistory && historyStore && historyEntryId) {
          historyStore.finalizeStroke(historyEntryId);
        }
      };
      try {
        syncStoreSelectionMaskToGpu(gpuRenderer);
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          if (hasPendingGpuCpuSyncTiles?.(visibleLayer.id)) continue;
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          syncLayerCanvasToGpu(gpuRenderer, sourceLayer, visibleLayer.revision, visibleLayer.id);
        }
        const gradientParams = toGpuGradientRenderParams(params, params.dirtyRect);
        const committedTiles = gpuRenderer.commitGradient({
          layerId: params.layerId,
          gradient: gradientParams,
          baseLayerCanvas: getAllocatedOrFilledLayerCanvas(layer),
          historyCapture:
            historyStore && historyEntryId
              ? {
                  entryId: historyEntryId,
                  store: historyStore,
                }
              : undefined,
        });
        if (committedTiles.length === 0) {
          discardCapturedStrokeHistory();
          return false;
        }
        shouldFinalizeHistory = true;
        trackCanvasDirtyTiles(params.layerId, committedTiles, GPU_TILE_SIZE);
        if (activeGpuGradientPreviewRef) {
          activeGpuGradientPreviewRef.current = null;
        }
        if (readbackMode === 'enabled') {
          compositeAndRender();
          await gpuRenderer.readbackTilesToLayer({
            layerId: params.layerId,
            tiles: committedTiles,
            targetCtx: layer.ctx,
          });
        } else {
          trackPendingGpuCpuSyncTiles(params.layerId, committedTiles);
          schedulePendingGpuCpuSync(params.layerId);
          compositeAndRender();
        }
        saveStrokeToHistory();
        updateThumbnail(params.layerId);
        return true;
      } catch (error) {
        discardCapturedStrokeHistory();
        console.warn('[GradientGpu] Failed to commit GPU gradient', {
          layerId: params.layerId,
          error,
        });
        return false;
      } finally {
        finalizeHistory();
        clearPendingGpuHistoryEntry();
      }
    },
    [
      activeGpuGradientPreviewRef,
      captureBeforeImage,
      clearPendingGpuHistoryEntry,
      compositeAndRender,
      discardCapturedStrokeHistory,
      getCapturedStrokeHistoryMeta,
      getVisibleGpuRenderableLayers,
      gpuCommitCoordinatorRef,
      gpuRendererRef,
      gpuStrokeHistoryStoreRef,
      hasPendingGpuCpuSyncTiles,
      layerRendererRef,
      layers,
      onBeforeCanvasMutation,
      saveStrokeToHistory,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
      updateThumbnail,
    ]
  );

  return {
    commitSelectionFillGpu,
    commitGradientGpu,
  };
}
