import { captureCanvasNow } from '@/artboard/content/captureCanvas';
import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import {
  clearItemSyncStatuses,
  markItemUnsynced,
  type ReturnStoreState,
} from '@/artboard/navigation/returnToBoard';
import { flushWorkspace } from '@/artboard/persist/boardPersistence';
import { runCaptureExclusive, waitForPendingCapture } from '@/artboard/returnRuntime';

export interface OpenCanvasStoreAccess {
  get: () => ReturnStoreState;
  set: (partial: Partial<ReturnStoreState>) => void;
}

export type OpenCanvasCaptureResult = 'captured' | 'stale' | 'not-open';

/**
 * Capture the canvas open in the board without leaving it (explicit save, idle capture,
 * page hide, app exit, loads). A canvas whose layers never finished loading is not
 * captured: the GPU does not hold its content. A failed read-back marks the canvas
 * unsynced (cause `capture`) and rethrows.
 */
export async function captureOpenCanvas(
  access: OpenCanvasStoreAccess,
  options?: { abortIfContentChanged?: boolean; canStartReadBack?: () => boolean }
): Promise<OpenCanvasCaptureResult> {
  const { get, set } = access;
  const state = get();
  const board = state.currentBoard;
  const linkedSession = state.linkedSession;
  if (!board || !linkedSession || state.canvasEntryState !== 'ready') return 'not-open';
  const itemId = linkedSession.itemId;
  let version: number | null;
  try {
    version = await runCaptureExclusive(
      async () =>
        await captureCanvasNow({
          get,
          set,
          target: {
            boardId: board.boardId,
            itemId,
            epoch: canvasContentRegistry.getEpoch(),
            hydrationSessionId: state.canvasHydrationSessionId,
            pendingResizeSync: state.pendingResizeSync,
          },
          abortIfContentChanged: options?.abortIfContentChanged,
          canStartReadBack: options?.canStartReadBack,
        })
    );
  } catch (error) {
    set({
      itemSyncStatuses: markItemUnsynced(get().itemSyncStatuses, [itemId], error, 'capture'),
    });
    throw error;
  }
  if (version === null) return 'stale';
  set({
    pendingResizeSync: null,
    itemSyncStatuses: clearItemSyncStatuses(get().itemSyncStatuses, [itemId], 'capture'),
  });
  return 'captured';
}

/**
 * A canvas whose read-back failed has strokes only on the GPU: report the save as failed
 * so exit and loads stop instead of dropping them.
 */
export function assertNoFailedCapture(state: Pick<ReturnStoreState, 'itemSyncStatuses'>): void {
  const failed = Object.entries(state.itemSyncStatuses)
    .filter(([, status]) => status.cause === 'capture')
    .map(([itemId]) => itemId);
  if (failed.length > 0) {
    throw new Error(`[artboard] Canvas content could not be read back: ${failed.join(', ')}`);
  }
}

/**
 * App exit (plan §5.7): capture the open canvas, wait for captures in flight, write the
 * workspace and wait for it. Throws when any of it failed; the exit is then cancelled.
 */
export async function flushBoardForExit(access: OpenCanvasStoreAccess): Promise<void> {
  if (!access.get().currentBoard) return;
  await captureOpenCanvas(access);
  await waitForPendingCapture();
  await flushWorkspace();
  assertNoFailedCapture(access.get());
}
