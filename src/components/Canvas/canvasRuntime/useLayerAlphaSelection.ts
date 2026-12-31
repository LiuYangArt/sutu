import { alphaSelection } from '@/document/interactionActions';
import { waitForCanvasEdits } from '../layerOperations/canvasEditOrder';
import { useEffect, useRef, type RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { cancelActiveSelectionMaskOperation } from '@/stores/selectionMaskOperations';
import {
  beginLayerAlphaSelectionPerf,
  markLayerAlphaSelectionPerf,
  markLayerAlphaSelectionPerfAt,
} from '@/utils/layerAlphaSelectionPerfDiag';

export type LayerAlphaSelectionStatus = 'applied' | 'empty' | 'stale';

interface UseLayerAlphaSelectionParams {
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  syncGpuLayerToCpu: (layerId: string) => Promise<boolean>;
  pushToast: (message: string, options: { variant: 'error' | 'info' }) => void;
  t: (key: string) => string;
}

import { documentTarget, prepareWrite, sameDocument } from '@/document/transactions';
/**
 * Installs the LayerPanel -> Canvas bridge that replaces the current selection
 * with a layer's raw pixel alpha. This is an explicit user-triggered edit, so
 * one GPU -> CPU readback per click is allowed; it must never run inside the
 * render, hover, thumbnail refresh or stroke paths.
 */
export function useLayerAlphaSelection(params: UseLayerAlphaSelectionParams): void {
  const paramsRef = useRef(params);
  const disposedRef = useRef(false);
  const inFlightRef = useRef<{
    requestId: number;
    before: SelectionSnapshot;
    phase: 'readback-or-mask' | 'outline';
  } | null>(null);

  useEffect(() => {
    paramsRef.current = params;
  });

  useEffect(() => {
    disposedRef.current = false;

    const readLayerPixels = async (layerId: string): Promise<ImageData> => {
      const {
        width,
        height,
        gpuDisplayActive,
        layerRendererRef,
        gpuRendererRef,
        syncGpuLayerToCpu,
      } = paramsRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (gpuDisplayActive && gpuRenderer) {
        return gpuRenderer.readbackLayerExport({ layerId, chunkSize: 2048 });
      }
      await syncGpuLayerToCpu(layerId);
      const layer = layerRendererRef.current?.getLayer(layerId);
      if (!layer) {
        throw new Error(`Layer not found for alpha selection: ${layerId}`);
      }
      return layer.ctx.getImageData(0, 0, width, height);
    };

    const loadLayerAlphaSelection = async (layerId: string): Promise<LayerAlphaSelectionStatus> => {
      const origin = documentTarget();
      const renderer = paramsRef.current.layerRendererRef.current;
      const prior = waitForCanvasEdits(paramsRef.current.layerRendererRef);
      if (prior) await prior;
      if (disposedRef.current || !sameDocument(origin)) return 'stale';
      const target = documentTarget();
      const { requestId, before } = useSelectionStore.getState().beginLayerAlphaSelection();
      inFlightRef.current = { requestId, before, phase: 'readback-or-mask' };
      const { width, height, gpuDisplayActive } = paramsRef.current;
      beginLayerAlphaSelectionPerf({
        requestId,
        layerId,
        sourceMode: gpuDisplayActive ? 'gpu' : 'cpu',
        documentWidth: width,
        documentHeight: height,
      });
      try {
        const source = await readLayerPixels(layerId);
        markLayerAlphaSelectionPerfAt(requestId, 'readbackMs');
        if (disposedRef.current || documentTarget().docId !== origin.docId) return 'stale';
        const store = useSelectionStore.getState();
        if (store.selectionMaskBuildId !== requestId) return 'stale';
        const status = await store.commitLayerAlphaSelection(
          requestId,
          source,
          width,
          height,
          (publish) => {
            const tx = prepareWrite(
              {
                ...target,
                layerId,
                selectionGeneration: requestId,
                expectedSelectionRevision: null,
              },
              () =>
                !disposedRef.current &&
                renderer === paramsRef.current.layerRendererRef.current &&
                useSelectionStore.getState().selectionMaskBuildId === requestId
            );
            try {
              return (
                tx?.commit(() => {
                  publish();
                  return true;
                }) ?? false
              );
            } finally {
              tx?.abort();
            }
          }
        );
        if (status === 'stale' && documentTarget().docId === origin.docId)
          store.failLayerAlphaSelection(requestId, before);
        if (status !== 'stale' && inFlightRef.current?.requestId === requestId) {
          inFlightRef.current.phase = 'outline';
        }
        markLayerAlphaSelectionPerfAt(requestId, 'maskReadyMs');
        markLayerAlphaSelectionPerf(requestId, { status });
        return status;
      } catch (error) {
        if (disposedRef.current || documentTarget().docId !== origin.docId) return 'stale';
        const store = useSelectionStore.getState();
        if (store.selectionMaskBuildId !== requestId) return 'stale';
        store.failLayerAlphaSelection(requestId, before);
        markLayerAlphaSelectionPerf(requestId, { status: 'error', error: String(error) });
        const {
          width: failWidth,
          height: failHeight,
          gpuDisplayActive: failGpuActive,
          pushToast,
          t,
        } = paramsRef.current;
        console.error('[LayerAlphaSelection] Failed to load layer alpha selection', {
          layerId,
          requestId,
          sourceMode: failGpuActive ? 'gpu' : 'cpu',
          size: `${failWidth}x${failHeight}`,
          error,
        });
        pushToast(t('selection.layerAlpha.error'), { variant: 'error' });
        throw error;
      } finally {
        if (
          inFlightRef.current?.requestId === requestId &&
          inFlightRef.current.phase === 'readback-or-mask'
        ) {
          inFlightRef.current = null;
        }
      }
    };

    const unregisterBridge = alphaSelection.register(loadLayerAlphaSelection);
    return () => {
      disposedRef.current = true;
      const inFlight = inFlightRef.current;
      inFlightRef.current = null;
      unregisterBridge();
      if (inFlight) {
        cancelActiveSelectionMaskOperation('layer-alpha-selection-unmount');
        if (inFlight.phase === 'readback-or-mask') {
          useSelectionStore.getState().failLayerAlphaSelection(inFlight.requestId, inFlight.before);
        }
      }
    };
  }, []);
}
