import { beginPixelEdit } from '@/document/layerRecovery';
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

export function requestPlacement(runtime: Runtime, patch: Placement) {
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
        runtime.markLayerDirty(id);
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
