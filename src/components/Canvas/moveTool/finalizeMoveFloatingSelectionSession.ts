import { finalizeFloatingSelectionSession as finalizeFloatingSelectionSessionStore } from '@/stores/floatingSelectionSession';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSelectionStore } from '@/stores/selection';
import type {
  AnchorMoveSelectionGpuParams,
  AnchorMoveSelectionGpuResult,
} from '../canvasRuntime/useCanvasGpuMovePreviewPipeline';

interface FinalizeMoveFloatingSelectionSessionArgs<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
> {
  reason: string;
  session: TSession | null;
  setSession: (session: TSession | null) => void;
  clearPreviewRaf: () => void;
  resetSessionToBase: (session: TSession) => void;
  clearMoveSelectionGpuPreview?: (sourceIds?: readonly string[], reason?: string) => void;
  discardMoveSelectionGpuCommit?: (entryId: string) => void;
  anchorMoveSelectionGpu?: (
    params: AnchorMoveSelectionGpuParams
  ) => AnchorMoveSelectionGpuResult | null;
  updateThumbnail: (layerId: string) => void;
  compositeAndRender: () => void;
}

export function finalizeMoveFloatingSelectionSession<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
>({
  reason,
  session,
  setSession,
  clearPreviewRaf,
  resetSessionToBase,
  clearMoveSelectionGpuPreview,
  discardMoveSelectionGpuCommit,
  anchorMoveSelectionGpu,
  updateThumbnail,
  compositeAndRender,
}: FinalizeMoveFloatingSelectionSessionArgs<TSession>): void {
  if (session && session.mode === 'selection') {
    setSession(null);
    clearPreviewRaf();
    session.cancelled = true;
    useSelectionStore.getState().cancelMove();
    resetSessionToBase(session);
  }

  const finalized = finalizeFloatingSelectionSessionStore(reason);
  if (!finalized || finalized.ownerTool === 'transform') {
    compositeAndRender();
    return;
  }

  if (reason === 'history-undo' || reason === 'history-redo') {
    if (finalized.sourceId) {
      clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
    }
    return;
  }

  const entryId = finalized.historyEntryId;
  if (!entryId) {
    if (finalized.sourceId) {
      clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
    }
    compositeAndRender();
    return;
  }

  const anchored = anchorMoveSelectionGpu?.({
    sessionId: finalized.sessionId,
    dx: finalized.offsetX,
    dy: finalized.offsetY,
    entryId,
  });
  if (!anchored) {
    discardMoveSelectionGpuCommit?.(entryId);
    if (finalized.sourceId) {
      clearMoveSelectionGpuPreview?.([finalized.sourceId], 'anchor-failed');
    }
    throw new Error(`Failed to anchor floating move session ${finalized.sessionId}`);
  }

  const selectionAfter = useSelectionStore.getState().createSnapshot();
  useSelectionMovePreviewStore.getState().clearPreview(finalized.sessionId);
  useHistoryStore.getState().pushStroke({
    layerId: finalized.layerId,
    entryId,
    snapshotMode: 'gpu',
    selectionBefore: finalized.selectionBefore,
    selectionAfter,
  });
  useDocumentStore.getState().markDirty();

  if (finalized.sourceId) {
    clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
  }
  updateThumbnail(finalized.layerId);
  compositeAndRender();
}
