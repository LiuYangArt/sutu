import { useEffect, useRef, type RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { cancelActiveSelectionMaskOperation } from '@/stores/selectionMaskOperations';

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

/**
 * Installs the LayerPanel -> Canvas bridge that replaces the current selection
 * with a layer's raw pixel alpha. This is an explicit user-triggered edit, so
 * one GPU -> CPU readback per click is allowed; it must never run inside the
 * render, hover, thumbnail refresh or stroke paths.
 */
export function useLayerAlphaSelection(params: UseLayerAlphaSelectionParams): void {
  const paramsRef = useRef(params);
  const disposedRef = useRef(false);
  const inFlightRef = useRef<{ requestId: number; before: SelectionSnapshot } | null>(null);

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
      const { requestId, before } = useSelectionStore.getState().beginLayerAlphaSelection();
      inFlightRef.current = { requestId, before };
      try {
        const source = await readLayerPixels(layerId);
        if (disposedRef.current) return 'stale';
        const store = useSelectionStore.getState();
        if (store.selectionMaskBuildId !== requestId) return 'stale';
        const { width, height } = paramsRef.current;
        return await store.commitLayerAlphaSelection(requestId, source, width, height);
      } catch (error) {
        if (disposedRef.current) return 'stale';
        const store = useSelectionStore.getState();
        if (store.selectionMaskBuildId !== requestId) return 'stale';
        store.failLayerAlphaSelection(requestId, before);
        const { width, height, gpuDisplayActive, pushToast, t } = paramsRef.current;
        console.error('[LayerAlphaSelection] Failed to load layer alpha selection', {
          layerId,
          requestId,
          sourceMode: gpuDisplayActive ? 'gpu' : 'cpu',
          size: `${width}x${height}`,
          error,
        });
        pushToast(t('selection.layerAlpha.error'), { variant: 'error' });
        throw error;
      } finally {
        if (inFlightRef.current?.requestId === requestId) {
          inFlightRef.current = null;
        }
      }
    };

    window.__canvasLoadLayerAlphaSelection = loadLayerAlphaSelection;
    return () => {
      disposedRef.current = true;
      const inFlight = inFlightRef.current;
      inFlightRef.current = null;
      delete window.__canvasLoadLayerAlphaSelection;
      if (inFlight) {
        cancelActiveSelectionMaskOperation('layer-alpha-selection-unmount');
        useSelectionStore.getState().failLayerAlphaSelection(inFlight.requestId, inFlight.before);
      }
    };
  }, []);
}
