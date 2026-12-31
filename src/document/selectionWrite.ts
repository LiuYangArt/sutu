import {
  documentTarget,
  prepareWrite,
  requireDocumentRecovery,
  sameDocument,
} from './transactions';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore, didSelectionChange, type SelectionSnapshot } from '@/stores/selection';
import { withSelectionMutationGuardBypass } from '@/stores/canvasMutationGuard';

export function publishSelection(
  action: () => void,
  record = true,
  origin = documentTarget(),
  generation = useSelectionStore.getState().selectionMaskBuildId,
  baseline?: SelectionSnapshot
) {
  const selection = useSelectionStore.getState();
  const tx = prepareWrite(
    {
      ...origin,
      layerId: '',
      selectionGeneration: generation,
      expectedSelectionRevision: selection.selectionMaskRevision,
    },
    () => useSelectionStore.getState().selectionMaskBuildId === generation,
    'selection'
  );
  if (!tx) return false;
  try {
    const before = baseline ?? selection.createSnapshot(),
      history = useHistoryStore.getState();
    return tx.commit(() => {
      try {
        action();
        if (record && didSelectionChange(before, useSelectionStore.getState().createSnapshot())) {
          history.pushSelection(before);
          const entries = useHistoryStore.getState().undoStack;
          const last = entries[entries.length - 1];
          if (last?.type !== 'selection' || last.before !== before)
            throw Error('SELECTION_HISTORY_REJECTED');
        }
        return true;
      } catch (error) {
        if (sameDocument(origin)) {
          try {
            withSelectionMutationGuardBypass(() => selection.applySnapshot(before));
            useHistoryStore.setState({
              undoStack: history.undoStack,
              redoStack: history.redoStack,
            });
          } catch {
            requireDocumentRecovery(origin);
          }
        }
        throw error;
      }
    });
  } finally {
    tx.abort();
  }
}

// The worker can finish after the document, device or active selection has changed.
export function maskPublication(before: SelectionSnapshot, requestId: number) {
  const origin = documentTarget();
  const rollback = () => {
    const live = useSelectionStore.getState();
    if (documentTarget().docId === origin.docId && live.selectionMaskBuildId === requestId)
      withSelectionMutationGuardBypass(() => live.applySnapshot(before));
  };
  return {
    rollback,
    commit: (apply: () => void, record = false) => {
      if (publishSelection(apply, record, origin, requestId, before)) return true;
      rollback();
      return false;
    },
  };
}
