import {
  beginHistoryTraversal,
  documentTarget,
  sameDocument,
  requireDocumentRecovery,
  documentNeedsRecovery,
} from '@/document/transactions';
import { useHistoryStore } from '@/stores/history';
import { requestRecoveryCheckpoint } from '@/document/layerRecovery';

type Step = () => Promise<boolean>;
// Each step owns its own writer. Back out only the exact entries we moved,
// never another document or a concurrent publication.
export async function traverseHistory(
  index: number,
  surface: { current: unknown },
  undo: Step,
  redo: Step
) {
  if (!Number.isInteger(index)) return false;
  const { undoStack, redoStack } = useHistoryStore.getState();
  const start = undoStack.length;
  const target = Math.max(0, Math.min(index + 1, start + redoStack.length));
  if (target === start) return true;
  const direction = target < start ? -1 : 1;
  const forward = direction < 0 ? undo : redo;
  const reverse = direction < 0 ? redo : undo;
  const origin = documentTarget(),
    renderer = surface.current;
  const valid = () =>
    sameDocument(origin) && renderer === surface.current && !documentNeedsRecovery();
  const release = beginHistoryTraversal();
  if (!release) return false;
  const itinerary = [...undoStack, ...[...redoStack].reverse()];
  let cursor = start;
  function matches() {
    const h = useHistoryStore.getState();
    return (
      valid() &&
      h.undoStack.length === cursor &&
      h.redoStack.length === itinerary.length - cursor &&
      h.undoStack.every((entry, i) => entry === itinerary[i]) &&
      h.redoStack.every((entry, i) => entry === itinerary[itinerary.length - 1 - i])
    );
  }
  async function compensate() {
    if (!matches()) {
      requireDocumentRecovery(origin);
      return;
    }
    if (cursor === start) return;
    try {
      while (cursor !== start) {
        if (!(await reverse())) throw Error('HISTORY_ROLLBACK_FAILED');
        cursor -= direction;
        if (!matches()) throw Error('HISTORY_ROLLBACK_CONFLICT');
      }
      requestRecoveryCheckpoint();
    } catch (error) {
      requireDocumentRecovery(origin);
      throw error;
    }
  }
  try {
    // A single step may anchor a floating selection and legitimately replace the top entry.
    if (Math.abs(target - start) === 1)
      return (await forward()) && valid() && useHistoryStore.getState().undoStack.length === target;
    while (cursor !== target) {
      let applied;
      try {
        applied = await forward();
      } catch (error) {
        await compensate();
        throw error;
      }
      if (!applied) {
        await compensate();
        return false;
      }
      cursor += direction;
      if (!matches()) {
        requireDocumentRecovery(origin);
        return false;
      }
    }
    return true;
  } finally {
    release();
  }
}
