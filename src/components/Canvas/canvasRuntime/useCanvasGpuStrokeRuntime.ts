import { requireDocumentRecovery, documentTarget, sameDocument } from '@/document/transactions';
import { useCallback, type MutableRefObject, type RefObject } from 'react';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { Rect } from '@/utils/strokeBuffer';
import { useHistoryStore } from '@/stores/history';
import type {
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeCommitCoordinator,
  GpuStrokeCommitResult,
  GpuStrokeHistoryStore,
} from '@/gpu';
import type { UseBrushRendererResult } from '../useBrushRenderer';
import type { TilingPreviewLayout } from '../tilingPreview';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import { floatingEditSessionStore } from '../floatingEdit/public';
import type { FreeTransformGpuPreviewPayload } from '../useFreeTransformTool';
import { logGpuTransformDiag } from '../transformGpuDiag';
import {
  GPU_TILE_SIZE,
  TILING_PREVIEW_FRAME_BUDGET_MS,
  TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT,
} from './shared';
import { syncLayerCanvasToGpu } from './syncLayerToGpu';

interface UseCanvasGpuStrokeRuntimeParams {
  activeLayerId: string | null;
  gpuDisplayActive: boolean;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
  tilingPreviewLayout: TilingPreviewLayout;
  isDrawingRef: MutableRefObject<boolean>;
  tilingPreviewOverBudgetStreakRef: MutableRefObject<number>;
  tilingPreviewStrokeEndOnlyRef: MutableRefObject<boolean>;
  activeGpuTransformPreviewRef: MutableRefObject<FreeTransformGpuPreviewPayload | null>;
  pendingGpuHistoryEntryIdRef: MutableRefObject<string | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuCommitCoordinatorRef: RefObject<GpuStrokeCommitCoordinator | null>;
  gpuStrokeHistoryStoreRef: RefObject<GpuStrokeHistoryStore | null>;
  getScratchHandle: UseBrushRendererResult['getScratchHandle'];
  getPreviewOpacity: UseBrushRendererResult['getPreviewOpacity'];
  getPreviewCompositeMode: UseBrushRendererResult['getPreviewCompositeMode'];
  getGpuRenderScale: UseBrushRendererResult['getGpuRenderScale'];
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: (mode?: 'normal' | 'force') => boolean;
  compositeAndRender: () => void;
  clearPendingGpuHistoryEntry: () => void;
  downgradeCapturedStrokeHistoryToCpu?: (
    layerId: string,
    entryId: string,
    dirtyRect: Rect
  ) => Promise<boolean>;
  trackPendingGpuCpuSyncTiles: (layerId: string, tiles: Array<{ x: number; y: number }>) => void;
  schedulePendingGpuCpuSync: (layerId: string) => void;
}

export function useCanvasGpuStrokeRuntime({
  activeLayerId,
  gpuDisplayActive,
  tilingEnabled,
  tilingPreviewEnabled,
  tilingPreviewLayout,
  isDrawingRef,
  tilingPreviewOverBudgetStreakRef,
  tilingPreviewStrokeEndOnlyRef,
  activeGpuTransformPreviewRef,
  pendingGpuHistoryEntryIdRef,
  gpuRendererRef,
  layerRendererRef,
  gpuCommitCoordinatorRef,
  gpuStrokeHistoryStoreRef,
  getScratchHandle,
  getPreviewOpacity,
  getPreviewCompositeMode,
  getGpuRenderScale,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  compositeAndRender,
  clearPendingGpuHistoryEntry,
  downgradeCapturedStrokeHistoryToCpu,
  trackPendingGpuCpuSyncTiles,
  schedulePendingGpuCpuSync,
}: UseCanvasGpuStrokeRuntimeParams) {
  const renderGpuFrame = useCallback(
    (showScratch: boolean) => {
      if (activeGpuTransformPreviewRef.current) {
        logGpuTransformDiag('Canvas', 'renderGpuFrame:while-transform-preview-active', {
          showScratch,
          transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          transformCount: activeGpuTransformPreviewRef.current.transforms.length,
        });
        if (!showScratch) {
          logGpuTransformDiag('Canvas', 'renderGpuFrame:redirect-composite-transform-preview', {
            transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          });
          compositeAndRender();
          return;
        }
      }
      const floatingSession = floatingEditSessionStore.peek();
      const shouldRenderIdleMoveOverlay =
        !showScratch &&
        floatingSession?.ownerTool === 'move' &&
        (floatingSession.status === 'active' || floatingSession.status === 'finalizing') &&
        Boolean(floatingSession.sourceId);
      if (shouldRenderIdleMoveOverlay) {
        logGpuTransformDiag('Canvas', 'renderGpuFrame:redirect-composite-idle-move-preview', {
          sessionId: floatingSession.sessionId,
          layerId: floatingSession.layerId,
        });
        compositeAndRender();
        return;
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;
      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        syncLayerCanvasToGpu(gpuRenderer, layer, visibleLayer.revision, visibleLayer.id);
      }
      const scratchHandle = showScratch ? getScratchHandle() : null;
      const strokeOpacity = showScratch ? getPreviewOpacity() : 1;
      const strokeCompositeMode = showScratch ? getPreviewCompositeMode() : 'paint';
      const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled('normal');
      const frameStartMs =
        gpuDisplayActive && tilingEnabled && tilingPreviewEnabled ? performance.now() : 0;
      gpuRenderer.renderLayerStackFrame({
        layers: visibleGpuLayers,
        activeLayerId,
        scratchTexture: showScratch ? (scratchHandle?.texture ?? null) : null,
        scratchSource: showScratch ? (scratchHandle?.sparseSource ?? null) : null,
        scratchDirtyRect: showScratch ? (scratchHandle?.dirtyRect ?? null) : null,
        scratchUpdateRect: showScratch ? (scratchHandle?.updateRect ?? null) : null,
        scratchStrokeSessionId: showScratch ? (scratchHandle?.strokeSessionId ?? null) : null,
        strokeOpacity: showScratch ? strokeOpacity : 1,
        compositeMode: showScratch ? strokeCompositeMode : 'paint',
        renderScale: showScratch ? (scratchHandle?.renderScale ?? getGpuRenderScale()) : 1,
        tilingPreview: gpuTilingPreviewEnabled
          ? { enabled: true, layout: tilingPreviewLayout }
          : null,
      });
      if (frameStartMs > 0 && isDrawingRef.current && showScratch) {
        const frameMs = performance.now() - frameStartMs;
        if (gpuTilingPreviewEnabled && frameMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
          tilingPreviewOverBudgetStreakRef.current += 1;
        } else if (gpuTilingPreviewEnabled) {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
          tilingPreviewStrokeEndOnlyRef.current = true;
        }
      }
    },
    [
      activeGpuTransformPreviewRef,
      activeLayerId,
      compositeAndRender,
      getGpuRenderScale,
      getPreviewCompositeMode,
      getPreviewOpacity,
      getScratchHandle,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      isDrawingRef,
      layerRendererRef,
      resolveGpuTilingPreviewEnabled,
      tilingEnabled,
      tilingPreviewEnabled,
      tilingPreviewLayout,
      tilingPreviewOverBudgetStreakRef,
      tilingPreviewStrokeEndOnlyRef,
    ]
  );

  const commitStrokeGpu = useCallback(
    async (targetLayerId: string | null = activeLayerId): Promise<GpuStrokeCommitResult> => {
      const origin = documentTarget();
      const coordinator = gpuCommitCoordinatorRef.current;
      if (!coordinator) {
        clearPendingGpuHistoryEntry();
        return {
          committed: false,
          dirtyRect: null,
          dirtyTiles: [],
          timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
        };
      }
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const historyEntryId = pendingGpuHistoryEntryIdRef.current;
      const current = () =>
        sameDocument(origin) &&
        gpuCommitCoordinatorRef.current === coordinator &&
        pendingGpuHistoryEntryIdRef.current === historyEntryId;
      const commitOptions =
        historyStore && historyEntryId
          ? {
              historyEntryId,
              historyStore,
              onHistoryEntriesEvicted: (entryIds: readonly string[]) => {
                if (current()) useHistoryStore.getState().removeEntriesById(entryIds);
              },
              onHistoryFallbackToCpu: downgradeCapturedStrokeHistoryToCpu,
            }
          : undefined;
      let result: GpuStrokeCommitResult;
      try {
        result = await coordinator.commit(targetLayerId, {
          ...commitOptions,
          isCurrent: current,
          onRecoveryRequired: () => {
            const now = documentTarget();
            if (now.docId === origin.docId) requireDocumentRecovery(now);
          },
        });
        if (!current()) throw Error('STALE_GPU_STROKE');
      } finally {
        if (current()) clearPendingGpuHistoryEntry();
      }
      if (targetLayerId && result.dirtyTiles.length > 0) {
        trackCanvasDirtyTiles(targetLayerId, result.dirtyTiles, GPU_TILE_SIZE);
      }
      if (
        targetLayerId &&
        result.dirtyTiles.length > 0 &&
        coordinator.getReadbackMode() === 'disabled'
      ) {
        trackPendingGpuCpuSyncTiles(targetLayerId, result.dirtyTiles);
        schedulePendingGpuCpuSync(targetLayerId);
      }
      return result;
    },
    [
      activeLayerId,
      clearPendingGpuHistoryEntry,
      downgradeCapturedStrokeHistoryToCpu,
      gpuCommitCoordinatorRef,
      gpuStrokeHistoryStoreRef,
      pendingGpuHistoryEntryIdRef,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
    ]
  );

  return {
    renderGpuFrame,
    commitStrokeGpu,
  };
}
