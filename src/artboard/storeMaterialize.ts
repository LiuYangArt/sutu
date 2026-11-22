import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemSyncStatusMap,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
} from '@/artboard/types';

interface MaterializedRuntimeBoardPatch {
  currentBoard: ArtboardRuntimeBoardState['board'];
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  appMode: AppMode;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  sutuSession: ArtboardSutuSessionState | null;
}

function buildPreviewUrls(runtimeBoard: ArtboardRuntimeBoardState): Record<string, string> {
  return Object.fromEntries(
    Object.entries(runtimeBoard.previews).map(([itemId, entry]) => [itemId, entry.dataUrl])
  );
}

/**
 * Store patch for a freshly loaded board (open, restore, checkpoint). Canvas content goes
 * to the content registry, not the store.
 */
export function buildMaterializedRuntimeBoardPatch(
  runtimeBoard: ArtboardRuntimeBoardState
): MaterializedRuntimeBoardPatch {
  const previewUrls = buildPreviewUrls(runtimeBoard);
  return {
    appMode: 'artboard-browse',
    currentBoard: runtimeBoard.board,
    currentBoardPath: runtimeBoard.boardPath,
    isBoardTempPath: runtimeBoard.isBoardTempPath,
    selectedItemId: runtimeBoard.board.lastOpenedItemId,
    previewUrls,
    displayPreviewCanvases: {},
    pendingDirtyTilesByItem: {},
    pendingDirtyTilePayloadsByItem: {},
    itemSyncStatuses: {},
    sutuSession: runtimeBoard.sutuSession,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
  };
}
