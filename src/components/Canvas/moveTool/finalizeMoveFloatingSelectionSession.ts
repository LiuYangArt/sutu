import {
  documentTarget,
  prepareWrite,
  requireDocumentRecovery,
  sameDocument,
} from '@/document/transactions';
import {
  peekFloatingSelectionSession,
  moveOriginCurrent,
  closeFinalizedFloatingSelectionSession,
  finalizeFloatingSelectionSession as finalizeFloatingSelectionSessionStore,
  invalidateFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import {
  withCanvasMutationGuardBypass,
  withSelectionMutationGuardBypass,
} from '@/stores/canvasMutationGuard';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSelectionStore } from '@/stores/selection';
import type {
  AnchorMoveSelectionGpuParams,
  AnchorMoveSelectionGpuResult,
  DiscardMoveSelectionGpuCommitResult,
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
  discardMoveSelectionGpuCommit?: (entryId: string) => DiscardMoveSelectionGpuCommitResult;
  restoreCpuMoveBeforeImage?: (layerId: string, beforeImage: ImageData) => void;
  anchorMoveSelectionGpu?: (
    params: AnchorMoveSelectionGpuParams
  ) => AnchorMoveSelectionGpuResult | null;

  updateThumbnail: (layerId: string) => void;
  compositeAndRender: () => void;
}

interface CancelMoveFloatingSelectionSessionArgs<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
> {
  reason: string;
  session: TSession | null;
  setSession: (session: TSession | null) => void;
  clearPreviewRaf: () => void;
  resetSessionToBase: (session: TSession) => void;
  clearMoveSelectionGpuPreview?: (sourceIds?: readonly string[], reason?: string) => void;
  discardMoveSelectionGpuCommit?: (entryId: string) => DiscardMoveSelectionGpuCommitResult;
  restoreCpuMoveBeforeImage?: (layerId: string, beforeImage: ImageData) => void;
  compositeAndRender: () => void;
}

export function cancelMoveFloatingSelectionSession<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
>({
  reason,
  session,
  setSession,
  clearPreviewRaf,
  resetSessionToBase,
  clearMoveSelectionGpuPreview,
  discardMoveSelectionGpuCommit,
  restoreCpuMoveBeforeImage,
  compositeAndRender,
}: CancelMoveFloatingSelectionSessionArgs<TSession>): void {
  if (session && session.mode === 'selection') {
    setSession(null);
    clearPreviewRaf();
    session.cancelled = true;
    withSelectionMutationGuardBypass(() => {
      useSelectionStore.getState().cancelMove();
    });
    resetSessionToBase(session);
  }

  const cancelled = invalidateFloatingSelectionSession(reason);
  if (!cancelled || cancelled.ownerTool === 'transform') {
    compositeAndRender();
    return;
  }

  if (cancelled.historySnapshotMode === 'cpu' && cancelled.cpuBeforeImage) {
    restoreCpuMoveBeforeImage?.(cancelled.layerId, cancelled.cpuBeforeImage);
  } else if (cancelled.historyEntryId) {
    discardMoveSelectionGpuCommit?.(cancelled.historyEntryId);
  } else {
    console.warn(
      '[move-diag] cancel floating move without history entry; CPU rollback unavailable',
      {
        sessionId: cancelled.sessionId,
        layerId: cancelled.layerId,
        reason,
      }
    );
  }
  const cancelledSelectionBefore = cancelled.selectionBefore;
  if (cancelledSelectionBefore) {
    withSelectionMutationGuardBypass(() => {
      useSelectionStore.getState().applySnapshot(cancelledSelectionBefore);
    });
  }
  if (cancelled.sourceId) {
    clearMoveSelectionGpuPreview?.([cancelled.sourceId], reason);
  }
  useSelectionMovePreviewStore.getState().clearPreview(cancelled.sessionId);
  compositeAndRender();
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
  restoreCpuMoveBeforeImage,
  updateThumbnail,
  compositeAndRender,
}: FinalizeMoveFloatingSelectionSessionArgs<TSession>): void {
  if (session && session.mode === 'selection') {
    setSession(null);
    clearPreviewRaf();
    session.cancelled = true;
    withSelectionMutationGuardBypass(() => {
      useSelectionStore.getState().cancelMove();
    });
    resetSessionToBase(session);
  }

  const candidate = peekFloatingSelectionSession();
  const origin = documentTarget();
  const selection = useSelectionStore.getState();
  if (candidate?.ownerTool === 'move' && !moveOriginCurrent(candidate.sessionId)) {
    invalidateFloatingSelectionSession('stale-document');
    throw Error('STALE_FLOATING_DOCUMENT');
  }
  const tx =
    candidate?.ownerTool === 'move' && candidate.historyEntryId
      ? prepareWrite(
          {
            ...origin,
            layerId: candidate.layerId,
            selectionGeneration: selection.selectionMaskBuildId,
            expectedSelectionRevision: selection.selectionMaskRevision,
          },
          () =>
            moveOriginCurrent(candidate.sessionId) &&
            peekFloatingSelectionSession()?.sessionId === candidate.sessionId,
          'move'
        )
      : undefined;
  if (tx === null) throw Error('FLOATING_WRITE_BUSY');
  try {
    const finalized = finalizeFloatingSelectionSessionStore(reason);
    if (!finalized) {
      compositeAndRender();
      return;
    }
    if (finalized.ownerTool === 'transform') {
      closeFinalizedFloatingSelectionSession(finalized.sessionId);
      compositeAndRender();
      return;
    }

    const entryId = finalized.historyEntryId;
    if (!entryId) {
      closeFinalizedFloatingSelectionSession(finalized.sessionId);
      if (finalized.sourceId) {
        clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
      }
      compositeAndRender();
      return;
    }

    const history = useHistoryStore.getState(),
      dirty = useDocumentStore.getState().isDirty;
    try {
      if (
        !tx?.commit(() => {
          const anchored = anchorMoveSelectionGpu?.({
            sessionId: finalized.sessionId,
            dx: finalized.offsetX,
            dy: finalized.offsetY,
            entryId,
            captureHistory: finalized.historySnapshotMode === 'gpu',
          });
          if (!anchored || anchored.entryId !== entryId || !anchored.committedTiles.length)
            throw Error('GPU_ANCHOR_REJECTED');
          const selectionAfter = withSelectionMutationGuardBypass(() => {
            const selectionBeforeAnchor = finalized.selectionBefore;
            if (selectionBeforeAnchor) {
              useSelectionStore.getState().applySnapshot(selectionBeforeAnchor);
            }
            const selectionStore = useSelectionStore.getState();
            selectionStore.commitMoveByOffset(
              finalized.offsetX,
              finalized.offsetY,
              finalized.canvasWidth,
              finalized.canvasHeight
            );
            return useSelectionStore.getState().createSnapshot();
          });
          useSelectionMovePreviewStore.getState().clearPreview(finalized.sessionId);
          useHistoryStore.getState().pushStroke({
            layerId: finalized.layerId,
            entryId,
            snapshotMode: finalized.historySnapshotMode,
            beforeImage: finalized.cpuBeforeImage ?? undefined,
            selectionBefore: finalized.selectionBefore,
            selectionAfter,
          });
          withCanvasMutationGuardBypass(() => {
            useDocumentStore.getState().markDirty();
          });

          return true;
        })
      )
        throw Error('ANCHOR_EXPIRED');
    } catch (cause) {
      let restored = false;
      try {
        if (sameDocument(origin)) {
          useHistoryStore.setState({ undoStack: history.undoStack, redoStack: history.redoStack });
          useDocumentStore.setState({ isDirty: dirty });
          if (
            finalized.historySnapshotMode === 'cpu' &&
            finalized.cpuBeforeImage &&
            restoreCpuMoveBeforeImage
          ) {
            restoreCpuMoveBeforeImage(finalized.layerId, finalized.cpuBeforeImage);
            restored = true;
          } else restored = discardMoveSelectionGpuCommit?.(entryId)?.rolledBack === true;
          const before = finalized.selectionBefore;
          if (before)
            withSelectionMutationGuardBypass(() =>
              useSelectionStore.getState().applySnapshot(before)
            );
          useSelectionMovePreviewStore.getState().clearPreview(finalized.sessionId);
        }
      } finally {
        if (!restored) requireDocumentRecovery(origin);
        closeFinalizedFloatingSelectionSession(finalized.sessionId);
        if (finalized.sourceId)
          clearMoveSelectionGpuPreview?.([finalized.sourceId], 'anchor-failed');
        compositeAndRender();
      }
      const error = Error(
        'Failed to anchor floating move session ' +
          finalized.sessionId +
          (restored ? ' (rolled back)' : ' (recovery required)')
      );
      Object.defineProperty(error, 'cause', { value: cause });
      throw error;
    }
    closeFinalizedFloatingSelectionSession(finalized.sessionId);
    if (finalized.sourceId) {
      clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
    }
    if (reason !== 'history-undo' && reason !== 'history-redo') {
      updateThumbnail(finalized.layerId);
      compositeAndRender();
    }
  } finally {
    tx?.abort();
  }
}
