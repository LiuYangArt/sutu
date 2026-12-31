import { placementFits } from '@/document/batchPlan';
import { requireDocumentRecovery } from '@/document/transactions';
import { recordNewLayer } from '@/document/contentBounds';
import { uploadPlacement } from './placementTiles';
import { guardCanvasMutation } from '@/stores/canvasMutationGuard';
import { requestRecoveryCheckpoint, beginPixelEdit } from '@/document/layerRecovery';
import { type Placement, stagePlacement } from '@/document/patch';
import { prepareWrite, sameDocument } from '@/document/transactions';
import { createHistoryEntryId, useHistoryStore } from '@/stores/history';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { orderCanvasEdit, selectionCommitInProgress } from './canvasEditOrder';
import type { UseLayerOperationsParams } from './types';

type Runtime = Pick<
  UseLayerOperationsParams,
  | 'layerRendererRef'
  | 'clearRuntime'
  | 'hasPendingGpuCpuSyncTiles'
  | 'syncGpuLayerForHistory'
  | 'markLayerDirty'
  | 'compositeAndRender'
> & { updateThumbnail: (id: string) => void };

function publishNewLayer(
  runtime: Runtime,
  patch: Placement,
  tx: NonNullable<ReturnType<typeof prepareWrite>>
) {
  const renderer = runtime.layerRendererRef.current!;
  const { region, target } = patch;
  const pixels = stagePlacement(new ImageData(region.width, region.height), patch);
  if (!pixels) return false;
  guardCanvasMutation('add-layer');
  const doc = useDocumentStore.getState();
  if (doc.layerSwitchLockedLayerId || !tx.valid()) return false;
  const id = crypto.randomUUID();
  const index = doc.layers.findIndex((l) => l.id === target.layerId) + 1;
  const meta = {
    id,
    name: 'PNG',
    type: 'raster' as const,
    visible: true,
    locked: false,
    opacity: patch.layerOpacity ?? 100,
    blendMode: 'normal' as const,
  };
  const layers = doc.layers.slice();
  layers.splice(index, 0, meta);
  const previous = {
    activeLayerId: target.layerId,
    selectedLayerIds: [...doc.selectedLayerIds],
    layerSelectionAnchorId: doc.layerSelectionAnchorId,
  };
  const history = useHistoryStore.getState();
  const ok = tx.commit(() => {
    try {
      renderer.createLayer(id, meta);
      renderer.setLayerImageData(id, pixels, region.x, region.y);
      renderer.setLayerOrder(layers.map((l) => l.id));
      if (!tx.valid()) throw Error('STALE_SNAPSHOT');
      useDocumentStore.setState({
        layers,
        activeLayerId: id,
        selectedLayerIds: [id],
        layerSelectionAnchorId: id,
        isDirty: true,
      });
      const verifyPublication = () => {
        const live = useDocumentStore.getState(),
          selection = useSelectionStore.getState();
        if (
          !sameDocument(target) ||
          live.layers !== layers ||
          live.activeLayerId !== id ||
          selection.selectionMaskBuildId !== target.selectionGeneration ||
          selection.selectionMaskRevision !== target.expectedSelectionRevision ||
          runtime.layerRendererRef.current !== renderer ||
          patch.grantLive?.() === false
        )
          throw Error('STALE_SNAPSHOT');
      };
      verifyPublication();
      history.pushAddLayer(id, meta, index, { x: region.x, y: region.y, pixels, previous });
      verifyPublication();
      const stack = useHistoryStore.getState().undoStack;
      const last = stack[stack.length - 1];
      if (last?.type !== 'addLayer' || last.layerId !== id) throw Error('HISTORY_FAILED');
    } catch (error) {
      // One failed compensation must not skip the remaining stores.
      for (const compensate of [
        () => renderer.removeLayer(id),
        () => renderer.setLayerOrder(doc.layers.map((l) => l.id)),
        () =>
          useHistoryStore.setState({ undoStack: history.undoStack, redoStack: history.redoStack }),
        () => useDocumentStore.setState({ ...previous, layers: doc.layers, isDirty: doc.isDirty }),
      ]) {
        if (!sameDocument(target)) break;
        try {
          compensate();
        } catch (failure) {
          requireDocumentRecovery(target);
          console.error('[Placement] Failed to roll back new layer', failure);
        }
      }
      throw error;
    }
    return true;
  });
  if (!ok) return false;
  uploadPlacement(id, region, runtime, true);
  recordNewLayer(id, region, pixels);
  requestRecoveryCheckpoint();
  runtime.updateThumbnail(id);
  runtime.compositeAndRender();
  return true;
}
export function requestPlacement(runtime: Runtime, patch: Placement) {
  if (
    patch.layerOpacity !== undefined &&
    (!patch.newLayer ||
      !Number.isInteger(patch.layerOpacity) ||
      patch.layerOpacity < 1 ||
      patch.layerOpacity > 100)
  )
    return Promise.resolve(false);
  if (!placementFits(patch, useDocumentStore.getState())) return Promise.resolve(false);
  const { target, region } = patch;
  const id = target.layerId;
  const renderer = runtime.layerRendererRef.current,
    layer = renderer?.getLayer(id);
  if (!target.authorized || !renderer || !layer) return Promise.resolve(false);
  return orderCanvasEdit(
    runtime.layerRendererRef,
    async () => {
      const tx = prepareWrite(target, () => {
        const doc = useDocumentStore.getState(),
          s = useSelectionStore.getState();
        return (
          runtime.layerRendererRef.current === renderer &&
          renderer.getLayer(id) === layer &&
          doc.activeLayerId === id &&
          doc.layers.some(
            (l) => l.id === id && l.type === 'raster' && !l.locked && !l.isBackground
          ) &&
          !runtime.clearRuntime?.busy() &&
          !selectionCommitInProgress() &&
          s.hasSelection &&
          s.selectionMaskBuildId === target.selectionGeneration &&
          s.selectionMaskRevision === target.expectedSelectionRevision
        );
      });
      if (!tx) return false;
      try {
        if (patch.newLayer) return publishNewLayer(runtime, patch, tx);
        await runtime.syncGpuLayerForHistory?.(id);
        if (!tx.valid() || runtime.hasPendingGpuCpuSyncTiles?.(id)) return false;
        const beforeImage = renderer.getLayerImageData(id, region);
        if (!beforeImage) return false;
        const staged = stagePlacement(beforeImage, patch);
        if (!staged) return false;
        const journal = beginPixelEdit(id, region);
        const entryId = createHistoryEntryId('image-placement');
        let rendered = staged;
        const ok = tx.commit(() => {
          try {
            renderer.setLayerImageData(id, staged, region.x, region.y);
            // Capture canvas alpha rounding in the bounded recovery record.
            if (journal) {
              const actual = renderer.getLayerImageData(id, region);
              if (!actual) throw Error('MISSING_PIXEL_RESULT');
              rendered = actual;
            }
            if (!tx.valid()) throw Error('STALE_SNAPSHOT');
            useHistoryStore.getState().pushStroke({
              layerId: id,
              entryId,
              snapshotMode: 'cpu',
              snapshotRegion: region,
              beforeImage,
              transferBeforeImage: true,
            });
            const stack = useHistoryStore.getState().undoStack,
              last = stack[stack.length - 1];
            if (last?.type !== 'stroke' || last.entryId !== entryId) throw Error('HISTORY_FAILED');
          } catch (error) {
            const stack = useHistoryStore.getState().undoStack,
              last = stack[stack.length - 1];
            if (last?.type !== 'stroke' || last.entryId !== entryId) {
              if (sameDocument(target) && renderer.getLayer(id) === layer)
                renderer.setLayerImageData(id, beforeImage, region.x, region.y);
              throw error;
            }
            console.error('[Placement] History subscriber failed', error);
          }
          return true;
        });
        if (!ok) return false;
        useDocumentStore.getState().setDirty(true);
        uploadPlacement(id, region, runtime);
        journal?.(rendered);
        runtime.updateThumbnail(id);
        runtime.compositeAndRender();
        return true;
      } finally {
        tx.abort();
      }
    },
    false
  );
}
