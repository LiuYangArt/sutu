import { useCallback, useEffect } from 'react';
import type { MutableRefObject } from 'react';
import {
  GPUContext,
  GpuCanvasRenderer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
  loadResidencyBudget,
  type GpuStrokePrepareResult,
} from '@/gpu';
import { useHistoryStore, type HistoryEntry } from '@/stores/history';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { getAllocatedOrFilledLayerCanvas } from '../canvasRuntime/syncLayerToGpu';

export function collectLiveGpuHistoryEntries(
  entries: readonly HistoryEntry[],
  liveIds: Set<string>
): void {
  for (const entry of entries) {
    if (entry.type !== 'stroke' && entry.type !== 'transform') continue;
    if (entry.snapshotMode !== 'gpu') continue;
    if (!entry.entryId) continue;
    liveIds.add(entry.entryId);
    if (entry.type === 'transform')
      for (const layer of entry.layers)
        if (layer.gpuOnly && layer.historyId) liveIds.add(layer.historyId);
  }
}

interface UseCanvasGpuHistoryBridgeParams {
  gpuAvailable: boolean;
  width: number;
  height: number;
  tileSize: number;
  layerFormat: GPUTextureFormat;
  gpuResidencyLogEnabled: boolean;
  resolveGpuHistoryBudgetBytes: (residencyBudgetBytes: number) => number;
  gpuCanvasRef: MutableRefObject<HTMLCanvasElement | null>;
  gpuRendererRef: MutableRefObject<GpuCanvasRenderer | null>;
  gpuCommitCoordinatorRef: MutableRefObject<GpuStrokeCommitCoordinator | null>;
  gpuStrokeHistoryStoreRef: MutableRefObject<GpuStrokeHistoryStore | null>;
  residencyBudgetLoggedRef: MutableRefObject<boolean>;
  layerRendererRef: MutableRefObject<LayerRenderer | null>;
  prepareStrokeEndGpu: () => Promise<GpuStrokePrepareResult>;
  clearScratchGpu: () => void;
}

export function useCanvasGpuHistoryBridge({
  gpuAvailable,
  width,
  height,
  tileSize,
  layerFormat,
  gpuResidencyLogEnabled,
  resolveGpuHistoryBudgetBytes,
  gpuCanvasRef,
  gpuRendererRef,
  gpuCommitCoordinatorRef,
  gpuStrokeHistoryStoreRef,
  residencyBudgetLoggedRef,
  layerRendererRef,
  prepareStrokeEndGpu,
  clearScratchGpu,
}: UseCanvasGpuHistoryBridgeParams): void {
  const pruneGpuStrokeHistory = useCallback(() => {
    const historyStore = gpuStrokeHistoryStoreRef.current;
    if (!historyStore) return;

    const { undoStack, redoStack } = useHistoryStore.getState();
    const liveIds = new Set<string>();
    collectLiveGpuHistoryEntries(undoStack, liveIds);
    collectLiveGpuHistoryEntries(redoStack, liveIds);
    historyStore.pruneExcept(liveIds);
  }, [gpuStrokeHistoryStoreRef]);

  useEffect(() => {
    if (!gpuAvailable) return;

    const device = GPUContext.getInstance().device;
    const gpuCanvas = gpuCanvasRef.current;
    if (!device || !gpuCanvas) return;

    if (!gpuRendererRef.current) {
      gpuRendererRef.current = new GpuCanvasRenderer(device, gpuCanvas, {
        tileSize,
        layerFormat,
        width,
        height,
      });
    }
    gpuRendererRef.current.setLayerCanvasResolver((layerId) =>
      getAllocatedOrFilledLayerCanvas(layerRendererRef.current?.getLayer(layerId))
    );

    const maxBufferBytes = device.limits?.maxBufferSize ?? 0;
    const defaultFallbackBudgetBytes = Math.max(
      512 * 1024 * 1024,
      Math.min(1024 * 1024 * 1024, Math.floor(maxBufferBytes * 0.5))
    );
    const budgetInfo = loadResidencyBudget(defaultFallbackBudgetBytes);
    gpuRendererRef.current.setResidencyBudgetBytes(budgetInfo.budgetBytes);
    const historyBudgetBytes = resolveGpuHistoryBudgetBytes(budgetInfo.budgetBytes);
    if (!gpuStrokeHistoryStoreRef.current) {
      gpuStrokeHistoryStoreRef.current = new GpuStrokeHistoryStore({
        device,
        tileSize,
        layerFormat,
        budgetBytes: historyBudgetBytes,
      });
    } else {
      gpuStrokeHistoryStoreRef.current.setBudgetBytes(historyBudgetBytes);
    }
    pruneGpuStrokeHistory();

    if (!residencyBudgetLoggedRef.current) {
      if (gpuResidencyLogEnabled) {
        const budgetMb = (budgetInfo.budgetBytes / (1024 * 1024)).toFixed(0);
        if (budgetInfo.source === 'probe') {
          const maxProbeGb = ((budgetInfo.maxAllocationBytes ?? 0) / (1024 * 1024 * 1024)).toFixed(
            2
          );
          // eslint-disable-next-line no-console
          console.info(
            `[GpuCanvasRenderer] Residency budget from probe: ${budgetMb} MB (probe max ${maxProbeGb} GiB)`
          );
        } else {
          // eslint-disable-next-line no-console
          console.info(`[GpuCanvasRenderer] Residency budget fallback: ${budgetMb} MB`);
        }
      }
      residencyBudgetLoggedRef.current = true;
    }

    gpuRendererRef.current.resize(width, height);
  }, [
    gpuAvailable,
    gpuCanvasRef,
    gpuRendererRef,
    gpuResidencyLogEnabled,
    gpuStrokeHistoryStoreRef,
    height,
    layerFormat,
    pruneGpuStrokeHistory,
    resolveGpuHistoryBudgetBytes,
    residencyBudgetLoggedRef,
    tileSize,
    width,
  ]);

  useEffect(() => {
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer) return;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer: (layerId: string) => {
        const layer = layerRendererRef.current?.getLayer(layerId);
        if (!layer) return null;
        return {
          getBaseLayerCanvas: () => getAllocatedOrFilledLayerCanvas(layer),
          getReadbackCtx: () => layer.ctx,
        };
      },
    });
    coordinator.setReadbackMode('disabled');
    gpuCommitCoordinatorRef.current = coordinator;
  }, [
    clearScratchGpu,
    gpuCommitCoordinatorRef,
    gpuRendererRef,
    layerRendererRef,
    prepareStrokeEndGpu,
  ]);

  useEffect(() => {
    pruneGpuStrokeHistory();
    const unsubscribe = useHistoryStore.subscribe(() => {
      pruneGpuStrokeHistory();
    });
    return () => {
      unsubscribe();
    };
  }, [pruneGpuStrokeHistory]);

  useEffect(() => {
    return () => {
      gpuStrokeHistoryStoreRef.current?.clear();
      gpuStrokeHistoryStoreRef.current = null;
    };
  }, [gpuStrokeHistoryStoreRef]);
}
