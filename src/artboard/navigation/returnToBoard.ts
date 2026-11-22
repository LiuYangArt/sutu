import { captureCanvasNow, type CaptureStoreState } from '@/artboard/content/captureCanvas';
import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import type { CanvasNavigationStoreState } from '@/artboard/navigation/enterCanvas';
import { finishArtboardFlow, markArtboardFlow, startArtboardFlow } from '@/artboard/perf';
import { requestWorkspaceSave } from '@/artboard/persist/boardPersistence';
import { getCurrentRuntimeKind, persistRecentBoardReference } from '@/artboard/persistence';
import {
  invalidateResidentCanvasSession,
  setResidentCanvasSessionState,
} from '@/artboard/residentCanvasSession';
import { runCaptureExclusive } from '@/artboard/returnRuntime';
import type { ArtboardItemSyncStatus, ArtboardItemSyncStatusMap } from '@/artboard/types';

export interface ReturnStoreState extends CanvasNavigationStoreState, CaptureStoreState {
  itemSyncStatuses: ArtboardItemSyncStatusMap;
}

export function markItemUnsynced(
  statuses: ArtboardItemSyncStatusMap,
  itemIds: readonly string[],
  error: unknown,
  cause: ArtboardItemSyncStatus['cause']
): ArtboardItemSyncStatusMap {
  if (itemIds.length === 0) return statuses;
  const message = error instanceof Error ? error.message : String(error);
  const next = { ...statuses };
  for (const itemId of itemIds) {
    // A failed capture outranks a failed write: only a new capture clears it.
    if (cause === 'workspace' && next[itemId]?.cause === 'capture') continue;
    next[itemId] = { state: 'unsynced', error: message, updatedAtMs: Date.now(), cause };
  }
  return next;
}

/** Drop statuses that `cause` no longer explains. */
export function clearItemSyncStatuses(
  statuses: ArtboardItemSyncStatusMap,
  itemIds: readonly string[],
  cause: ArtboardItemSyncStatus['cause']
): ArtboardItemSyncStatusMap {
  const cleared = itemIds.filter((itemId) => statuses[itemId]?.cause === cause);
  if (cleared.length === 0) return statuses;
  const next = { ...statuses };
  for (const itemId of cleared) delete next[itemId];
  return next;
}

/**
 * Switch back to the board and capture the canvas in the background. A canvas whose layers
 * never finished loading is not captured: the GPU does not hold its content.
 */
export function returnToBoardAction(args: {
  get: () => ReturnStoreState;
  set: (partial: Partial<ReturnStoreState>) => void;
}): boolean {
  const state = args.get();
  const board = state.currentBoard;
  const linkedSession = state.linkedSession;
  if (!board || !linkedSession) return false;
  const item = board.items.find((candidate) => candidate.id === linkedSession.itemId);
  if (!item) return false;

  const entryReady = state.canvasEntryState === 'ready';
  const pendingResizeSync = state.pendingResizeSync;
  const returnFlowId = startArtboardFlow('return-to-board', {
    board_id: board.boardId,
    item_id: item.id,
  });
  if (entryReady) setResidentCanvasSessionState(board.boardId, item.id, 'leased-for-return');
  args.set({
    appMode: 'artboard-browse',
    selectedItemId: item.id,
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'ready',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
  });
  void persistRecentBoardReference({
    runtime: getCurrentRuntimeKind(),
    boardPath: args.get().currentBoardPath,
    boardId: board.boardId,
    linkedSession: null,
  });
  markArtboardFlow(returnFlowId, 'artboard-selectable', {
    status: 'success',
    canvas_entry_state: state.canvasEntryState,
  });

  if (!entryReady) {
    invalidateResidentCanvasSession();
    finishArtboardFlow(returnFlowId, 'capture-skipped', { reason: 'canvas-not-ready' });
    return true;
  }

  const target = {
    boardId: board.boardId,
    itemId: item.id,
    epoch: canvasContentRegistry.getEpoch(),
    hydrationSessionId: state.canvasHydrationSessionId,
    pendingResizeSync,
  };
  void runCaptureExclusive(async () => {
    try {
      const version = await captureCanvasNow({ get: args.get, set: args.set, target });
      setResidentCanvasSessionState(target.boardId, target.itemId, 'ready');
      finishArtboardFlow(returnFlowId, 'captured', { status: version === null ? 'stale' : 'ok' });
      if (version !== null) {
        args.set({
          itemSyncStatuses: clearItemSyncStatuses(
            args.get().itemSyncStatuses,
            [target.itemId],
            'capture'
          ),
        });
        requestWorkspaceSave();
      }
    } catch (error) {
      // The resident canvas still holds the strokes; re-entering reuses it.
      setResidentCanvasSessionState(target.boardId, target.itemId, 'ready');
      args.set({
        itemSyncStatuses: markItemUnsynced(
          args.get().itemSyncStatuses,
          [target.itemId],
          error,
          'capture'
        ),
      });
      finishArtboardFlow(returnFlowId, 'capture-failed', {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      console.error(`[artboard] capture on return failed for ${target.itemId}`, error);
    }
  });
  return true;
}
