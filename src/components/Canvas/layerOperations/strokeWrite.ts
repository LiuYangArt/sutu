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
    held?: Extract<import('@/stores/history').HistoryEntry, { type: 'stroke' }>
  ) => Promise<boolean>
) {
  const h = useHistoryStore.getState(),
    stack = direction === 'undo' ? h.undoStack : h.redoStack;
  const entry = stack[stack.length - 1];
  if (entry?.type !== 'stroke' || entry.entryId.startsWith('image-placement-'))
    return apply(() => true);
  const target = targetFor(entry.layerId),
    renderer = surface.current;
  const current = () =>
    sameDocument(target) &&
    renderer === surface.current &&
    documentTarget().expectedRevision === target.expectedRevision;
  const tx = prepareWrite(target, current);
  if (!tx) return Promise.resolve(false);
  return (async () => {
    try {
      const success = await apply(current, entry);
      if (!current()) return false;
      if (!success) return false;
      const latest = useHistoryStore.getState();
      if (
        latest.undoStack !== h.undoStack ||
        latest.redoStack !== h.redoStack ||
        h[direction]() !== entry
      )
        throw Error('HISTORY_CURSOR_CHANGED');
      return tx.finishHistory();
    } catch (error) {
      if (current()) useHistoryStore.setState({ undoStack: h.undoStack, redoStack: h.redoStack });
      throw error;
    } finally {
      tx.abort();
    }
  })();
}
