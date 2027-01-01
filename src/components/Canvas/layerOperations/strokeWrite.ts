import { beginPixelEdit, requestRecoveryCheckpoint } from '@/document/layerRecovery';
import { getHistoryOwner } from '@/stores/desktopWorkspaceState';
import {
  documentTarget,
  prepareWrite,
  sameDocument,
  requireDocumentRecovery,
} from '@/document/transactions';
import { useHistoryStore } from '@/stores/history';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import type { UseLayerOperationsParams } from './types';

type Surface = UseLayerOperationsParams['layerRendererRef'];
let nestedLayer: string | undefined;
export function insideMovePublication(id: string, write: () => void) {
  const previous = nestedLayer;
  nestedLayer = id;
  try {
    write();
  } finally {
    nestedLayer = previous;
  }
}
function targetFor(layerId: string) {
  const selection = useSelectionStore.getState();
  return {
    ...documentTarget(),
    layerId,
    selectionGeneration: selection.selectionMaskBuildId,
    expectedSelectionRevision: selection.selectionMaskRevision,
  };
}
export function captureStrokeOwner(surface: Surface, layerId: string) {
  const target = targetFor(layerId),
    renderer = surface.current,
    active = useDocumentStore.getState().activeLayerId;
  const current = () =>
    sameDocument(target) &&
    renderer === surface.current &&
    useDocumentStore.getState().activeLayerId === active &&
    target.expectedRevision === documentTarget().expectedRevision;
  return {
    current,
    publish(write: () => void) {
      if (!current()) return false;
      if (nestedLayer === layerId) {
        write();
        return true;
      }
      const tx = prepareWrite(
        { ...target, contentVersion: documentTarget().contentVersion },
        current,
        'stroke-end'
      );
      if (!tx) throw Error('STROKE_PUBLICATION_BUSY');
      const h = useHistoryStore.getState();
      try {
        return tx.commit(() => {
          write();
          return true;
        });
      } catch (error) {
        if (sameDocument(target)) {
          useHistoryStore.setState({ undoStack: h.undoStack, redoStack: h.redoStack });
          requireDocumentRecovery(target);
        }
        throw error;
      } finally {
        tx.abort();
      }
    },
  };
}

// Keep the history cursor on the committed entry until the asynchronous GPU step finishes.
export function replayStroke(
  surface: Surface,
  direction: 'undo' | 'redo',
  apply: (
    current: () => boolean,
    held?: Extract<import('@/stores/history').HistoryEntry, { type: 'stroke' | 'transform' }>
  ) => Promise<boolean>
) {
  const h = useHistoryStore.getState(),
    stack = direction === 'undo' ? h.undoStack : h.redoStack;
  const entry = stack[stack.length - 1];
  if (entry?.type === 'selection') {
    if (entry.owner !== undefined && entry.owner !== getHistoryOwner())
      return Promise.resolve(false);
    const state = useSelectionStore.getState();
    const snapshot = direction === 'undo' ? entry.before : entry.after;
    if (!snapshot || state.selectionMaskPending) return Promise.resolve(false);
    const target = targetFor('');
    const tx = prepareWrite(target, () => true);
    if (!tx) return Promise.resolve(false);
    try {
      const previous = state.createSnapshot();
      return Promise.resolve(
        tx.commit(() => {
          try {
            state.applySnapshot(snapshot);
            const latest = useHistoryStore.getState();
            if (
              latest.undoStack !== h.undoStack ||
              latest.redoStack !== h.redoStack ||
              h[direction]() !== entry
            )
              throw Error('STALE_SELECTION_CURSOR');
            if (direction === 'undo') entry.after = previous;
            return true;
          } catch (error) {
            try {
              state.applySnapshot(previous);
            } catch {
              requireDocumentRecovery(target);
            }
            throw error;
          }
        })
      );
    } finally {
      tx.abort();
    }
  }
  if (
    entry?.type !== 'transform' &&
    (entry?.type !== 'stroke' || entry.entryId.startsWith('image-placement-'))
  )
    return apply(() => true);
  if (entry.type === 'transform' && entry.epoch !== undefined && entry.epoch !== getHistoryOwner())
    return Promise.resolve(false);
  const target = targetFor(
      entry.type === 'stroke' ? entry.layerId : (entry.layers[0]?.layerId ?? '')
    ),
    renderer = surface.current;
  const current = () =>
    sameDocument(target) &&
    renderer === surface.current &&
    documentTarget().expectedRevision === target.expectedRevision;
  const tx = prepareWrite(target, current);
  if (!tx) return Promise.resolve(false);
  return (async () => {
    try {
      const clearImage =
        entry.type === 'stroke' && entry.entryId.startsWith('clear-layer-')
          ? direction === 'undo'
            ? entry.beforeImage
            : entry.afterImage
          : undefined;
      const journal =
        entry.type === 'stroke' && clearImage
          ? beginPixelEdit(
              entry.layerId,
              { x: 0, y: 0, width: clearImage.width, height: clearImage.height },
              direction === 'redo' ? entry.beforeImage : undefined
            )
          : undefined;
      const success = await apply(current, entry);
      if (!success) return false;
      if (!current()) {
        if (documentTarget().docId === target.docId) requireDocumentRecovery(documentTarget());
        return false;
      }
      const latest = useHistoryStore.getState();
      if (latest.undoStack !== h.undoStack || latest.redoStack !== h.redoStack) {
        // A competing publication must never be overwritten with the captured arrays.
        requireDocumentRecovery(target);
        throw Error('HISTORY_CURSOR_CHANGED');
      }
      if (h[direction]() !== entry || !tx.finishHistory()) {
        requireDocumentRecovery(target);
        throw Error('HISTORY_COMMIT_FAILED');
      }
      if (clearImage) {
        if (journal) journal(clearImage);
        else requestRecoveryCheckpoint();
      }
      if (entry.type === 'transform' || entry.entryId.startsWith('curves-'))
        requestRecoveryCheckpoint();
      return true;
    } finally {
      tx.abort();
    }
  })();
}
