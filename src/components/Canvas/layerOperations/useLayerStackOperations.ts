import { useCallback } from 'react';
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
  pushMergeLayers: (params: {
    targetLayerId: string;
    targetBeforeMeta: Layer;
    targetAfterMeta: Layer;
    targetBeforeImage: ImageData;
    targetAfterImage: ImageData;
    removedLayers: RemovedLayerSnapshot[];
    beforeOrder: string[];
    afterOrder: string[];
    beforeSelection: LayerSelectionStateSnapshot;
    afterSelection: LayerSelectionStateSnapshot;
  }) => void;
  pushToast: (message: string, options?: { variant?: ToastVariant; durationMs?: number }) => string;
}

interface MergeCandidateSnapshot {
  id: string;
  index: number;
  meta: Layer;
  imageData: ImageData;
}

export function useLayerStackOperations({
  width,
  height,
  layerRendererRef,
  compositeAndRender,
  markLayerDirty,
  updateThumbnail,
  onBeforeCanvasMutation,
  setDocumentDirty,
  pushRemoveLayer,
  pushRemoveLayers,
  pushMergeLayers,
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

  const commitMergedLayers = useCallback(
    (mergeCandidates: MergeCandidateSnapshot[], targetLayerId: string): number => {
      const renderer = layerRendererRef.current;
      if (!renderer || mergeCandidates.length < 2) return 0;

      const docState = useDocumentStore.getState();
      const sortedCandidates = [...mergeCandidates].sort((left, right) => left.index - right.index);
      const target = sortedCandidates.find((candidate) => candidate.id === targetLayerId);
      if (!target) return 0;

      const tempRenderer = new LayerRenderer(width, height);
      const mergeOrder: string[] = [];
      for (const candidate of sortedCandidates) {
        mergeOrder.push(candidate.id);
        tempRenderer.createLayer(candidate.id, {
          visible: true,
          opacity: candidate.meta.opacity,
          blendMode: candidate.meta.blendMode,
          isBackground: false,
        });
        tempRenderer.setLayerImageData(candidate.id, candidate.imageData);
      }
      tempRenderer.setLayerOrder(mergeOrder);
      const mergedCanvas = tempRenderer.composite();

      const targetLayer = renderer.getLayer(target.id);
      if (!targetLayer) return 0;

      const targetBeforeImage = renderer.getLayerImageData(target.id);
      if (!targetBeforeImage) return 0;

      const removedLayers: RemovedLayerSnapshot[] = sortedCandidates
        .filter((candidate) => candidate.id !== target.id)
        .map((candidate) => ({
          layerId: candidate.id,
          layerMeta: { ...candidate.meta },
          layerIndex: candidate.index,
          imageData: candidate.imageData,
        }));
      const removedIdSet = new Set(removedLayers.map((item) => item.layerId));
      const beforeOrder = docState.layers.map((layer) => layer.id);
      const beforeSelection = cloneLayerSelectionState(getDocumentLayerSelectionSnapshot());

      onBeforeCanvasMutation?.('merge-layers');

      targetLayer.ctx.clearRect(0, 0, width, height);
      targetLayer.ctx.drawImage(mergedCanvas, 0, 0);
      renderer.updateLayer(target.id, { blendMode: 'normal', opacity: 100 });

      for (const removed of removedLayers) {
        renderer.removeLayer(removed.layerId);
      }

      useDocumentStore.setState((state) => {
        const newLayers = state.layers
          .filter((layer) => !removedIdSet.has(layer.id))
          .map((layer) =>
            layer.id === target.id ? { ...layer, blendMode: 'normal', opacity: 100 } : layer
          );
        return {
          layers: newLayers,
          activeLayerId: target.id,
          selectedLayerIds: [target.id],
          layerSelectionAnchorId: target.id,
        };
      });

      const targetAfterMeta = useDocumentStore
        .getState()
        .layers.find((layer) => layer.id === target.id);
      const targetAfterImage = renderer.getLayerImageData(target.id);
      if (!targetAfterMeta || !targetAfterImage) return 0;

      const afterOrder = useDocumentStore.getState().layers.map((layer) => layer.id);
      const afterSelection = cloneLayerSelectionState(getDocumentLayerSelectionSnapshot());
      pushMergeLayers({
        targetLayerId: target.id,
        targetBeforeMeta: target.meta,
        targetAfterMeta: { ...targetAfterMeta },
        targetBeforeImage,
        targetAfterImage,
        removedLayers,
        beforeOrder,
        afterOrder,
        beforeSelection,
        afterSelection,
      });

      renderer.setLayerOrder(afterOrder);
      setDocumentDirty(true);
      compositeAndRender();
      markLayerDirty([target.id, ...removedLayers.map((item) => item.layerId)]);
      updateThumbnail(target.id);

      return sortedCandidates.length;
    },
    [
      compositeAndRender,
      height,
      layerRendererRef,
      markLayerDirty,
      onBeforeCanvasMutation,
      pushMergeLayers,
      setDocumentDirty,
      updateThumbnail,
      width,
    ]
  );

  const handleMergeDownLayer = useCallback(
    (layerId: string): number => {
      const renderer = layerRendererRef.current;
      if (!renderer) return 0;

      const docState = useDocumentStore.getState();
      const upperIndex = docState.layers.findIndex((layer) => layer.id === layerId);
      if (upperIndex <= 0) return 0;

      const upperLayer = docState.layers[upperIndex];
      const lowerLayer = docState.layers[upperIndex - 1];
      if (!upperLayer || !lowerLayer) return 0;
      if (upperLayer.locked || lowerLayer.locked) return 0;
      if (!upperLayer.visible || !lowerLayer.visible) return 0;
      if (lowerLayer.type !== 'raster') return 0;

      const lowerImageData = renderer.getLayerImageData(lowerLayer.id);
      const upperImageData = renderer.getLayerImageData(upperLayer.id);
      if (!lowerImageData || !upperImageData) return 0;

      return commitMergedLayers(
        [
          {
            id: lowerLayer.id,
            index: upperIndex - 1,
            meta: { ...lowerLayer },
            imageData: lowerImageData,
          },
          {
            id: upperLayer.id,
            index: upperIndex,
            meta: { ...upperLayer },
            imageData: upperImageData,
          },
        ],
        lowerLayer.id
      );
    },
    [commitMergedLayers, layerRendererRef]
  );

  const handleMergeSelectedLayers = useCallback(
    (
      layerIds: string[],
      options?: {
        allowBackground?: boolean;
      }
    ): number => {
      const renderer = layerRendererRef.current;
      if (!renderer) return 0;

      const allowBackground = options?.allowBackground === true;
      const uniqueLayerIds = Array.from(new Set(layerIds));
      if (uniqueLayerIds.length === 0) return 0;
      if (uniqueLayerIds.length === 1) {
        const layerId = uniqueLayerIds[0];
        if (!layerId) return 0;
        return handleMergeDownLayer(layerId);
      }

      const docState = useDocumentStore.getState();
      const mergeCandidates: MergeCandidateSnapshot[] = [];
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
        mergeCandidates.push({
          id: layerId,
          index: layerIndex,
          meta: { ...layerMeta },
          imageData,
        });
      }

      if (mergeCandidates.length < 2) {
        showProtectedLayerSkipToast(lockedSkipped, backgroundSkipped);
        return 0;
      }

      mergeCandidates.sort((left, right) => left.index - right.index);
      const target = mergeCandidates[mergeCandidates.length - 1];
      if (!target) return 0;
      const mergedCount = commitMergedLayers(mergeCandidates, target.id);
      showProtectedLayerSkipToast(lockedSkipped, backgroundSkipped);

      return mergedCount;
    },
    [commitMergedLayers, handleMergeDownLayer, layerRendererRef, showProtectedLayerSkipToast]
  );

  const handleMergeAllLayers = useCallback((): number => {
    const docState = useDocumentStore.getState();
    return handleMergeSelectedLayers(
      docState.layers.map((layer) => layer.id),
      {
        allowBackground: true,
      }
    );
  }, [handleMergeSelectedLayers]);

  return {
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
  };
}
