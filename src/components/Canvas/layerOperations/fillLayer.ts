import {
  documentTarget,
  prepareWrite,
  sameDocument,
  documentWriteActive,
} from '@/document/transactions';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { getPaintInputActivity } from '@/stores/canvasContentActivity';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { orderCanvasEdit, selectionAtDispatch } from './canvasEditOrder';
import { fillWithMask } from './shared';
import type { UseLayerOperationsParams } from './types';

type Runtime = Pick<
  UseLayerOperationsParams,
  | 'layerRendererRef'
  | 'clearRuntime'
  | 'markLayerDirty'
  | 'compositeAndRender'
  | 'syncGpuLayerForHistory'
  | 'hasPendingGpuCpuSyncTiles'
  | 'onBeforeCanvasMutation'
> & { updateThumbnail: (id: string) => void };

export function requestFill(r: Runtime, color: string) {
  const { activeLayerId: id, width, height } = useDocumentStore.getState();
  const renderer = r.layerRendererRef.current;
  const origin = documentTarget();
  if (!id || !renderer || !color || documentWriteActive()) return Promise.resolve(false);
  const available = () => {
    const doc = useDocumentStore.getState();
    return (
      sameDocument(origin) &&
      renderer === r.layerRendererRef.current &&
      doc.activeLayerId === id &&
      doc.width === width &&
      doc.height === height &&
      doc.layers.some((l) => l.id === id && !l.locked && l.type === 'raster') &&
      !getPaintInputActivity().strokeActive &&
      !isAppExitBlockingInput() &&
      !useTransformToolbarStore.getState().isActive
    );
  };
  if (!available()) return Promise.resolve(false);
  const initial = useSelectionStore.getState();
  const ready =
    initial.hasSelection || initial.selectionMaskPending
      ? selectionAtDispatch(available)
      : async () => {
          const s = useSelectionStore.getState();
          return (
            !s.hasSelection &&
            !s.selectionMaskPending &&
            s.selectionMaskBuildId === initial.selectionMaskBuildId
          );
        };
  return orderCanvasEdit(
    r.layerRendererRef,
    async () => {
      if (!available()) return false;
      await r.clearRuntime?.finish();
      if (!available() || !(await ready()) || !available()) return false;
      r.onBeforeCanvasMutation?.();
      const layer = renderer.getLayer(id);
      const selection = useSelectionStore.getState();
      if (
        !layer ||
        selection.selectionMaskPending ||
        (selection.hasSelection && !selection.selectionMask)
      )
        return false;
      const mask = selection.hasSelection ? selection.selectionMask : null;
      const target = {
        ...documentTarget(),
        layerId: id,
        selectionGeneration: selection.selectionMaskBuildId,
        expectedSelectionRevision: selection.selectionMaskRevision,
      };
      const tx = prepareWrite(target, () => {
        const s = useSelectionStore.getState();
        return (
          available() &&
          !r.clearRuntime?.busy() &&
          renderer.getLayer(id) === layer &&
          s.revision === selection.revision &&
          s.selectionMaskBuildId === target.selectionGeneration &&
          s.selectionMask === selection.selectionMask &&
          !s.selectionMaskPending
        );
      });
      if (!tx) return false;
      try {
        await r.syncGpuLayerForHistory?.(id);
        if (!tx.valid() || r.hasPendingGpuCpuSyncTiles?.(id)) return false;
        const beforeImage = renderer.getLayerImageData(id);
        if (!beforeImage) return false;
        const entryId = createHistoryEntryId(mask ? 'fill-selection' : 'fill-layer');
        const published = tx.commit(() => {
          try {
            if (mask) fillWithMask(layer.ctx, mask, color, width, height);
            else {
              layer.ctx.fillStyle = color;
              layer.ctx.fillRect(0, 0, width, height);
            }
            if (!tx.valid()) throw Error('Stale fill');
            useHistoryStore
              .getState()
              .pushStroke({ layerId: id, entryId, snapshotMode: 'cpu', beforeImage });
            const stack = useHistoryStore.getState().undoStack;
            const last = stack[stack.length - 1];
            if (last?.type !== 'stroke' || last.entryId !== entryId)
              throw Error('Missing fill history');
          } catch (error) {
            const stack = useHistoryStore.getState().undoStack;
            const last = stack[stack.length - 1];
            if (last?.type !== 'stroke' || last.entryId !== entryId) {
              if (sameDocument(origin) && renderer.getLayer(id) === layer)
                renderer.setLayerImageData(id, beforeImage);
              throw error;
            }
            console.error('[Fill] History subscriber failed', error);
          }
          return true;
        });
        if (!published) return false;
        useDocumentStore.getState().setDirty(true);
        r.markLayerDirty(id);
        r.updateThumbnail(id);
        r.compositeAndRender();
        return true;
      } finally {
        tx.abort();
      }
    },
    false
  );
}
