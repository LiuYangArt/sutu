import { useCallback, useEffect } from 'react';
import { useDocumentStore } from '@/stores/document';
import { getTilingPreviewDisplaySize } from '../tilingPreview';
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

export function collectLiveGpuHistoryEntries(
  entries: readonly HistoryEntry[],
  liveIds: Set<string>
): void {
  for (const entry of entries) {
    if (entry.type !== 'stroke' && entry.type !== 'transform') continue;
    if (entry.snapshotMode !== 'gpu') continue;
    if (!entry.entryId) continue;
    liveIds.add(entry.entryId);
  }
}

function resolveRendererPresentationSize(args: {
  gpuDisplayActive: boolean;
  gpuTilingPreviewRuntimeSupported: boolean;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
  width: number;
  height: number;
}): {
  presentationWidth: number;
  presentationHeight: number;
} {
  const {
    gpuDisplayActive,
    gpuTilingPreviewRuntimeSupported,
    tilingEnabled,
    tilingPreviewEnabled,
    width,
    height,
  } = args;
  const tilingPreviewDisplayActive =
    gpuDisplayActive && tilingEnabled && tilingPreviewEnabled && gpuTilingPreviewRuntimeSupported;
  if (!tilingPreviewDisplayActive) {
    return {
      presentationWidth: width,
      presentationHeight: height,
    };
  }

  const documentKind = useDocumentStore.getState().metadata.documentKind;
  const displaySize = getTilingPreviewDisplaySize({
    width,
    height,
    layout: documentKind === 'skysphere' ? 'panoramaX' : 'tileXY',
  });
  return {
    presentationWidth: displaySize.width,
    presentationHeight: displaySize.height,
  };
}

interface UseCanvasGpuHistoryBridgeParams {
  gpuAvailable: boolean;
  gpuDisplayActive: boolean;
  gpuTilingPreviewRuntimeSupported: boolean;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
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
  gpuDisplayActive,
  gpuTilingPreviewRuntimeSupported,
  tilingEnabled,
  tilingPreviewEnabled,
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
      });
    }

    const budgetInfo = loadResidencyBudget();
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
    const { presentationWidth, presentationHeight } = resolveRendererPresentationSize({
      gpuDisplayActive,
      gpuTilingPreviewRuntimeSupported,
      tilingEnabled,
      tilingPreviewEnabled,
      width,
      height,
    });
    gpuRendererRef.current.setPresentationSize(presentationWidth, presentationHeight);
  }, [
    gpuAvailable,
    gpuCanvasRef,
    gpuDisplayActive,
    gpuRendererRef,
    gpuResidencyLogEnabled,
    gpuStrokeHistoryStoreRef,
    gpuTilingPreviewRuntimeSupported,
    height,
    layerFormat,
    pruneGpuStrokeHistory,
    resolveGpuHistoryBudgetBytes,
    residencyBudgetLoggedRef,
    tileSize,
    tilingEnabled,
    tilingPreviewEnabled,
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
        return { canvas: layer.canvas, ctx: layer.ctx };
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
