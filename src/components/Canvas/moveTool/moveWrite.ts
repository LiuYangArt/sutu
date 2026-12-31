import { insideMovePublication } from '../layerOperations/strokeWrite';
import { getCanvasEditCount } from '@/stores/canvasContentActivity';
import { documentTarget, prepareWrite, sameDocument } from '@/document/transactions';
import { useSelectionStore } from '@/stores/selection';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import type { UseMoveToolParams } from './useMoveToolTypes';

export function bindMoveWrite(ref: UseMoveToolParams['layerRendererRef'], id: string) {
  const renderer = ref.current,
    layer = renderer?.getLayer(id),
    doc = useDocumentStore.getState();
  const origin = documentTarget(),
    s = useSelectionStore.getState();
  const target = {
    ...origin,
    layerId: id,
    selectionGeneration: s.selectionMaskBuildId,
    expectedSelectionRevision: s.selectionMaskRevision,
  };
  function current() {
    const active = useDocumentStore.getState();
    return (
      !!layer &&
      sameDocument(origin) &&
      ref.current === renderer &&
      renderer?.getLayer(id) === layer &&
      active.activeLayerId === doc.activeLayerId &&
      active.width === doc.width &&
      active.height === doc.height
    );
  }
  let edits = getCanvasEditCount();
  const valid = () =>
    current() &&
    edits === getCanvasEditCount() &&
    useSelectionStore.getState().selectionMaskBuildId === target.selectionGeneration &&
    useSelectionStore.getState().selectionMaskRevision === target.expectedSelectionRevision;
  function acquire() {
    // Baseline GPU uploads mirror CPU data. Reject edits by other writers.
    const tx = prepareWrite(
      { ...target, contentVersion: documentTarget().contentVersion },
      valid,
      'move'
    );
    if (!tx) throw Error('STALE_MOVE');
    return tx;
  }
  // Initial placement writes GPU tiles and dirty flags synchronously, before pointer-up.
  // Only accept these changes inside our own exclusive staging interval.
  function stage(place: () => void) {
    const tx = acquire();
    try {
      place();
      edits = getCanvasEditCount();
    } finally {
      tx.abort();
    }
  }
  function publish(write: () => void) {
    const tx = acquire();
    const h = useHistoryStore.getState();
    try {
      if (
        !tx.commit(() => {
          insideMovePublication(id, write);
          return true;
        })
      )
        throw Error('STALE_MOVE');
    } catch (error) {
      if (current()) useHistoryStore.setState({ undoStack: h.undoStack, redoStack: h.redoStack });
      throw error;
    } finally {
      tx.abort();
    }
  }
  return { current, valid, stage, publish };
}
