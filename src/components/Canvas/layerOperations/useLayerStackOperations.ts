import { mergeTransaction } from './mergeTransaction';
import { registerMerge } from '@/document/mergeActions';
import { useCallback, useEffect } from 'react';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { ToastVariant } from '@/stores/toast';
import { LayerRenderer } from '@/utils/layerRenderer';
import type { LayerSelectionStateSnapshot, RemovedLayerSnapshot } from './types';
import { cloneLayerSelectionState, getDocumentLayerSelectionSnapshot } from './shared';

interface UseLayerStackOperationsParams {
  width: number;
  height: number;
  layerRendererRef: React.RefObject<LayerRenderer | null>;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  onBeforeCanvasMutation?: (reason?: string) => void;
  setDocumentDirty: (dirty: boolean) => void;
  pushRemoveLayer: (
    layerId: string,
    layerMeta: Layer,
    layerIndex: number,
    imageData: ImageData
  ) => void;
  pushRemoveLayers: (
    layers: RemovedLayerSnapshot[],
    beforeSelection: LayerSelectionStateSnapshot,
    afterSelection: LayerSelectionStateSnapshot
  ) => void;
  syncGpuLayerForHistory?: (id: string) => Promise<boolean>;
  hasPendingGpuCpuSyncTiles?: (id: string) => boolean;
  pushToast: (message: string, options?: { variant?: ToastVariant; durationMs?: number }) => string;
}

export function useLayerStackOperations({
  syncGpuLayerForHistory,
  hasPendingGpuCpuSyncTiles,
  layerRendererRef,
  compositeAndRender,
  markLayerDirty,
  updateThumbnail,
  onBeforeCanvasMutation,
  setDocumentDirty,
  pushRemoveLayer,
  pushRemoveLayers,

  pushToast,
}: UseLayerStackOperationsParams) {
  const showProtectedLayerSkipToast = useCallback(
    (lockedSkipped: number, backgroundSkipped: number): void => {
      if (lockedSkipped <= 0 && backgroundSkipped <= 0) return;
      const parts: string[] = [];
      if (lockedSkipped > 0) parts.push(`${lockedSkipped} locked`);
      if (backgroundSkipped > 0) parts.push(`${backgroundSkipped} background`);
      pushToast(`Skipped ${parts.join(' + ')} layer(s).`, { variant: 'info' });
    },
    [pushToast]
  );

  const handleRemoveLayer = useCallback(
    (layerId: string) => {
      const renderer = layerRendererRef.current;
      if (!renderer) return;

      const documentLayers = useDocumentStore.getState().layers;
      const layerIndex = documentLayers.findIndex((layer) => layer.id === layerId);
      if (layerIndex === -1) return;

      const layerState = documentLayers[layerIndex];
      const imageData = renderer.getLayerImageData(layerId);
      if (!layerState || !imageData) return;

      onBeforeCanvasMutation?.('remove-layer');
      pushRemoveLayer(layerId, layerState, layerIndex, imageData);

      renderer.removeLayer(layerId);
      useDocumentStore.getState().removeLayer(layerId);

      compositeAndRender();
      markLayerDirty(layerId);
    },
    [compositeAndRender, layerRendererRef, markLayerDirty, onBeforeCanvasMutation, pushRemoveLayer]
  );

  const handleRemoveLayers = useCallback(
    (
      layerIds: string[],
      options?: {
        allowBackground?: boolean;
      }
    ): number => {
      const renderer = layerRendererRef.current;
      if (!renderer) return 0;

      const allowBackground = options?.allowBackground === true;
      const docState = useDocumentStore.getState();
      const uniqueLayerIds = Array.from(new Set(layerIds));
      const removable: RemovedLayerSnapshot[] = [];
      let lockedSkipped = 0;
      let backgroundSkipped = 0;

      for (const layerId of uniqueLayerIds) {
        const layerIndex = docState.layers.findIndex((layer) => layer.id === layerId);
        if (layerIndex < 0) continue;

        const layerMeta = docState.layers[layerIndex];
        if (!layerMeta) continue;
        if (layerMeta.locked) {
          lockedSkipped += 1;
          continue;
        }
        if (layerMeta.isBackground && !allowBackground) {
          backgroundSkipped += 1;
          continue;
        }

        const imageData = renderer.getLayerImageData(layerId);
        if (!imageData) continue;
        removable.push({ layerId, layerMeta: { ...layerMeta }, layerIndex, imageData });
      }

      if (removable.length === 0) {
        showProtectedLayerSkipToast(lockedSkipped, backgroundSkipped);
        return 0;
      }

      onBeforeCanvasMutation?.('remove-layers');
      const beforeSelection = cloneLayerSelectionState(getDocumentLayerSelectionSnapshot());
      const removableIdSet = new Set(removable.map((item) => item.layerId));

      for (const item of removable) {
        renderer.removeLayer(item.layerId);
      }

      const lowestRemovedIndex = Math.min(...removable.map((item) => item.layerIndex));
      useDocumentStore.setState((state) => {
        const newLayers = state.layers.filter((layer) => !removableIdSet.has(layer.id));
        const fallbackIndex = Math.max(0, Math.min(lowestRemovedIndex, newLayers.length - 1));
        const nextActive =
          state.activeLayerId && !removableIdSet.has(state.activeLayerId)
            ? state.activeLayerId
            : (newLayers[fallbackIndex]?.id ?? null);
        return {
          layers: newLayers,
          activeLayerId: nextActive,
          selectedLayerIds: nextActive ? [nextActive] : [],
          layerSelectionAnchorId: nextActive,
        };
      });

      const afterSelection = cloneLayerSelectionState(getDocumentLayerSelectionSnapshot());
      pushRemoveLayers(removable, beforeSelection, afterSelection);

      setDocumentDirty(true);
      compositeAndRender();
      markLayerDirty(removable.map((item) => item.layerId));
      showProtectedLayerSkipToast(lockedSkipped, backgroundSkipped);

      return removable.length;
    },
    [
      compositeAndRender,
      layerRendererRef,
      markLayerDirty,
      onBeforeCanvasMutation,
      pushRemoveLayers,
      setDocumentDirty,
      showProtectedLayerSkipToast,
    ]
  );

  const handleMergeSelectedLayers = useCallback(
    (ids: string[], all = false) =>
      mergeTransaction(
        {
          layerRendererRef,
          syncGpuLayerForHistory,
          hasPendingGpuCpuSyncTiles,
          onBeforeCanvasMutation,
          markLayerDirty,
          compositeAndRender,
          updateThumbnail,
        },
        ids,
        all,
        showProtectedLayerSkipToast
      ),
    [
      layerRendererRef,
      syncGpuLayerForHistory,
      hasPendingGpuCpuSyncTiles,
      onBeforeCanvasMutation,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
      showProtectedLayerSkipToast,
    ]
  );
  const handleMergeAllLayers = useCallback(
    () =>
      handleMergeSelectedLayers(
        useDocumentStore.getState().layers.map((l) => l.id),
        true
      ),
    [handleMergeSelectedLayers]
  );
  useEffect(
    () => registerMerge((ids) => (ids ? handleMergeSelectedLayers(ids) : handleMergeAllLayers())),
    [handleMergeSelectedLayers, handleMergeAllLayers]
  );
  return { handleRemoveLayer, handleRemoveLayers, handleMergeSelectedLayers, handleMergeAllLayers };
}
