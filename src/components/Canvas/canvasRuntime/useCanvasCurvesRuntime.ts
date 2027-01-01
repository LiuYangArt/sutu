import { documentTarget, requireDocumentRecovery } from '@/document/transactions';
import { useCallback, type RefObject } from 'react';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TilingPreviewLayout } from '../tilingPreview';
import type { CurvesPreviewPayload, CurvesCommitResult } from '@/types/curves';
import { applyCurvesToImageData, curvesPayloadToLuts } from '@/utils/curvesRenderer';
import type {
  GpuCanvasRenderer,
  GpuCurvesRenderParams,
  GpuRenderableLayer,
  GpuStrokeCommitCoordinator,
} from '@/gpu';
import {
  useCurvesSessionController,
  type CurvesSessionState,
} from '../canvasSession/useCurvesSessionController';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import { GPU_TILE_SIZE } from './shared';
import {
  cloneCurvesSessionImageData,
  createCurvesRuntimeError,
  resolveSelectionDirtyRect,
} from '../canvasSession/curvesSessionUtils';
import {
  selectionBoundsToRect,
  syncSelectionMaskSnapshotToGpu,
  syncStoreSelectionMaskToGpu,
  useCanvasGpuSelectionSync,
} from './useCanvasGpuSelectionSync';
import { getAllocatedOrFilledLayerCanvas, syncLayerCanvasToGpu } from './syncLayerToGpu';

interface UseCanvasCurvesRuntimeParams {
  activeLayerId: string | null;
  layers: Layer[];
  width: number;
  height: number;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gradientPreviewCanvasRef: RefObject<HTMLCanvasElement | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuCommitCoordinatorRef: RefObject<GpuStrokeCommitCoordinator | null>;
  gpuDisplayActive: boolean;
  gpuCurvesPathAvailable: boolean;
  enableGpuCurves: boolean;
  onBeforeCanvasMutation?: () => void;
  clearGradientPreview: () => void;
  compositeAndRender: () => void;
  markLayerDirty: (layerId: string) => void;
  updateThumbnail: (layerId: string) => void;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: () => boolean;
  tilingPreviewLayout: TilingPreviewLayout;
  trackPendingGpuCpuSyncTiles: (
    layerId: string,
    tileCoords: Array<{ x: number; y: number }>
  ) => void;
  schedulePendingGpuCpuSync: (layerId: string) => void;
  discardCapturedStrokeHistory: () => void;
  clearPendingGpuHistoryEntry: () => void;
}

export function useCanvasCurvesRuntime({
  activeLayerId,
  layers,
  width,
  height,
  layerRendererRef,
  gradientPreviewCanvasRef,
  gpuRendererRef,
  gpuCommitCoordinatorRef,
  gpuDisplayActive,
  gpuCurvesPathAvailable,
  enableGpuCurves,
  onBeforeCanvasMutation,
  clearGradientPreview,
  compositeAndRender,
  markLayerDirty,
  updateThumbnail,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  tilingPreviewLayout,
  trackPendingGpuCpuSyncTiles,
  schedulePendingGpuCpuSync,
  discardCapturedStrokeHistory,
  clearPendingGpuHistoryEntry,
}: UseCanvasCurvesRuntimeParams): void {
  const renderCurvesPreviewCpu = useCallback(
    (session: CurvesSessionState, payload: CurvesPreviewPayload) => {
      const renderer = layerRendererRef.current;
      if (!renderer) return;
      if (!payload.previewEnabled) {
        clearGradientPreview();
        return;
      }
      const luts = curvesPayloadToLuts(payload);
      const previewImage = applyCurvesToImageData({
        baseImageData: session.baseImageData,
        luts,
        selectionMask: session.selectionMask,
      });
      const previewCtx = session.previewCanvas.getContext('2d');
      if (!previewCtx) return;
      previewCtx.putImageData(previewImage, 0, 0);
      const overlay = gradientPreviewCanvasRef.current;
      if (!overlay) return;
      const overlayCtx = overlay.getContext('2d');
      if (!overlayCtx) return;
      overlayCtx.clearRect(0, 0, width, height);
      const composed = renderer.composite(undefined, undefined, {
        activeLayerId: session.layerId,
        canvas: session.previewCanvas,
      });
      overlayCtx.drawImage(composed, 0, 0);
    },
    [clearGradientPreview, gradientPreviewCanvasRef, height, layerRendererRef, width]
  );

  const renderCurvesPreviewGpu = useCallback(
    (session: CurvesSessionState, payload: CurvesPreviewPayload) => {
      if (!payload.previewEnabled) {
        compositeAndRender();
        return;
      }
      if (!gpuDisplayActive) {
        throw new Error('GPU display path inactive');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) {
        throw new Error('GPU renderer unavailable');
      }
      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        syncLayerCanvasToGpu(gpuRenderer, layer, visibleLayer.revision, visibleLayer.id);
      }
      const dirtyRect = resolveSelectionDirtyRect(width, height, session.selectionBounds);
      const luts = curvesPayloadToLuts(payload);
      const curvesParams: GpuCurvesRenderParams = {
        rgbLut: luts.rgb,
        redLut: luts.red,
        greenLut: luts.green,
        blueLut: luts.blue,
        dirtyRect,
      };
      gpuRenderer.renderLayerStackFrameWithCurvesPreview({
        layers: visibleGpuLayers,
        activeLayerId: session.layerId,
        curves: curvesParams,
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        tilingPreviewLayout,
      });
    },
    [
      compositeAndRender,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      height,
      layerRendererRef,
      resolveGpuTilingPreviewEnabled,
      tilingPreviewLayout,
      width,
    ]
  );

  const restoreGpuSelectionMaskFromStore = useCallback(() => {
    syncStoreSelectionMaskToGpu(gpuRendererRef.current);
  }, [gpuRendererRef]);

  const applyCurvesSessionSelectionMask = useCallback(
    (
      mask: ImageData | null,
      bounds?: { x: number; y: number; width: number; height: number } | null
    ) => {
      syncSelectionMaskSnapshotToGpu(
        gpuRendererRef.current,
        mask,
        bounds ? selectionBoundsToRect(bounds) : undefined
      );
    },
    [gpuRendererRef]
  );

  const clearCurvesPreviewVisual = useCallback(() => {
    clearGradientPreview();
    if (gpuDisplayActive) {
      compositeAndRender();
    }
  }, [clearGradientPreview, compositeAndRender, gpuDisplayActive]);

  const commitCurvesGpu = useCallback(
    async (
      session: CurvesSessionState,
      payload: CurvesPreviewPayload
    ): Promise<CurvesCommitResult> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) {
        return {
          ok: false,
          canForceCpuCommit: true,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'GPU 提交前置条件不满足。',
          }),
        };
      }
      const layerState = layers.find((layer) => layer.id === session.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: '当前图层不可提交（锁定或不可见）。',
          }),
        };
      }
      const layer = renderer.getLayer(session.layerId);
      if (!layer) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: '目标图层不存在。',
          }),
        };
      }
      onBeforeCanvasMutation?.();
      let attempted = false;
      const readbackMode = gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          syncLayerCanvasToGpu(gpuRenderer, sourceLayer, visibleLayer.revision, visibleLayer.id);
        }
        const dirtyRect = resolveSelectionDirtyRect(width, height, session.selectionBounds);
        const luts = curvesPayloadToLuts(payload);
        const curvesParams: GpuCurvesRenderParams = {
          rgbLut: luts.rgb,
          redLut: luts.red,
          greenLut: luts.green,
          blueLut: luts.blue,
          dirtyRect,
        };
        if (!session.owns()) throw Error('STALE_CURVES');
        attempted = true;
        const committedTiles = gpuRenderer.commitCurves({
          layerId: session.layerId,
          curves: curvesParams,
          baseLayerCanvas: getAllocatedOrFilledLayerCanvas(layer),
        });
        if (committedTiles.length === 0) {
          discardCapturedStrokeHistory();
          return {
            ok: false,
            canForceCpuCommit: true,
            error: createCurvesRuntimeError({
              code: 'GPU_COMMIT_FAILED',
              stage: 'commit',
              message: 'GPU 曲线提交未生成有效 tile。',
            }),
          };
        }
        trackCanvasDirtyTiles(session.layerId, committedTiles, GPU_TILE_SIZE);
        if (readbackMode === 'enabled') {
          const missing = new Set(committedTiles.map((t) => t.x + ',' + t.y));
          await gpuRenderer.readbackTilesToLayer({
            shouldAbort: () => !session.owns(),
            requireResident: () => true,
            onTileWritten: (t) => {
              missing.delete(t.x + ',' + t.y);
            },
            layerId: session.layerId,
            tiles: committedTiles,
            targetCtx: layer.ctx,
          });
          if (!session.owns() || missing.size) throw Error('INCOMPLETE_CURVES_READBACK');
        }
        useHistoryStore.getState().pushStroke({
          layerId: session.layerId,
          entryId: session.sessionId,
          snapshotMode: 'cpu',
          beforeImage: cloneCurvesSessionImageData(session.baseImageData),
        });
        useDocumentStore.getState().markDirty();
        updateThumbnail(session.layerId);
        compositeAndRender();
        if (readbackMode !== 'enabled') {
          trackPendingGpuCpuSyncTiles(session.layerId, committedTiles);
          schedulePendingGpuCpuSync(session.layerId);
        }
        return {
          ok: true,
          appliedMode: 'gpu',
          canForceCpuCommit: false,
        };
      } catch (error) {
        if (attempted && session.origin.docId === documentTarget().docId) {
          if (!session.owns()) requireDocumentRecovery(documentTarget());
          else
            try {
              gpuRenderer.removeLayer(session.layerId);
              renderer.setLayerImageData(session.layerId, session.baseImageData);
              markLayerDirty(session.layerId);
              compositeAndRender();
            } catch (rollback) {
              requireDocumentRecovery(session.origin);
              throw rollback;
            }
        }

        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'commit',
          code: 'GPU_COMMIT_FAILED',
          error,
        });
        return {
          ok: false,
          canForceCpuCommit: true,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'GPU 曲线提交失败。',
            error,
          }),
        };
      } finally {
        if (session.owns()) {
          clearPendingGpuHistoryEntry();
          restoreGpuSelectionMaskFromStore();
        }
      }
    },
    [
      clearPendingGpuHistoryEntry,
      compositeAndRender,
      discardCapturedStrokeHistory,
      markLayerDirty,
      getVisibleGpuRenderableLayers,
      gpuCommitCoordinatorRef,
      gpuRendererRef,
      height,
      layerRendererRef,
      layers,
      onBeforeCanvasMutation,
      restoreGpuSelectionMaskFromStore,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
      updateThumbnail,
      width,
    ]
  );

  const commitCurvesCpu = useCallback(
    async (
      session: CurvesSessionState,
      payload: CurvesPreviewPayload
    ): Promise<CurvesCommitResult> => {
      const renderer = layerRendererRef.current;
      if (!renderer) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'CPU 提交前置条件不满足。',
          }),
        };
      }
      const layerState = layers.find((layer) => layer.id === session.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: '当前图层不可提交（锁定或不可见）。',
          }),
        };
      }
      try {
        onBeforeCanvasMutation?.();
        const luts = curvesPayloadToLuts(payload);
        const nextImage = applyCurvesToImageData({
          baseImageData: session.baseImageData,
          luts,
          selectionMask: session.selectionMask,
        });
        renderer.setLayerImageData(session.layerId, nextImage);
        useHistoryStore.getState().pushStroke({
          layerId: session.layerId,
          entryId: session.sessionId,
          snapshotMode: 'cpu',
          beforeImage: cloneCurvesSessionImageData(session.baseImageData),
        });
        useDocumentStore.getState().markDirty();
        markLayerDirty(session.layerId);
        updateThumbnail(session.layerId);
        compositeAndRender();
      } catch (error) {
        if (session.origin.docId === documentTarget().docId) {
          if (!session.owns()) requireDocumentRecovery(documentTarget());
          else
            try {
              renderer.setLayerImageData(session.layerId, session.baseImageData);
              markLayerDirty(session.layerId);
              compositeAndRender();
            } catch (rollback) {
              requireDocumentRecovery(session.origin);
              throw rollback;
            }
        }

        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'commit',
          code: 'CPU_COMMIT_FAILED',
          error,
        });
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'CPU 曲线提交失败。',
            error,
          }),
        };
      }
      return {
        ok: true,
        appliedMode: 'cpu',
        canForceCpuCommit: false,
      };
    },
    [
      compositeAndRender,
      layerRendererRef,
      layers,
      markLayerDirty,
      onBeforeCanvasMutation,
      updateThumbnail,
    ]
  );

  const { hasActiveCurvesSession } = useCurvesSessionController({
    activeLayerId,
    layers,
    width,
    height,
    layerRendererRef,
    gpuCurvesPathAvailable,
    enableGpuCurves,
    clearCurvesPreviewVisual,
    restoreGpuSelectionMaskFromStore,
    applySessionSelectionMask: applyCurvesSessionSelectionMask,
    renderCurvesPreviewCpu,
    renderCurvesPreviewGpu,
    commitCurvesGpu,
    commitCurvesCpu,
  });

  useCanvasGpuSelectionSync({
    gpuRendererRef,
    gpuDisplayActive,
    isSuspended: hasActiveCurvesSession,
  });
}
