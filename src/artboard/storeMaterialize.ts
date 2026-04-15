import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemSyncStatusMap,
  ArtboardLinkedSessionState,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
  ArtboardReturnCommitState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
} from '@/artboard/types';
import { cloneProjectSnapshot } from '@/artboard/projectBridge';

interface MaterializeRuntimeBoardBaseState {
  linkedSession: ArtboardLinkedSessionState | null;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitError: string | null;
  sutuSession: ArtboardSutuSessionState | null;
}

export interface MaterializeRuntimeBoardOptions {
  preserveNavigationState?: boolean;
}

interface MaterializedRuntimeBoardPatch {
  currentBoard: ArtboardRuntimeBoardState['board'];
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  managedSnapshots: ArtboardRuntimeBoardState['managedSnapshots'];
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  appMode?: AppMode;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitError: string | null;
  sutuSession: ArtboardSutuSessionState | null;
}

export function buildMaterializedRuntimeBoardPatch(
  runtimeBoard: ArtboardRuntimeBoardState,
  state: MaterializeRuntimeBoardBaseState,
  options: MaterializeRuntimeBoardOptions = {}
): MaterializedRuntimeBoardPatch {
  const preserveNavigationState = options.preserveNavigationState === true;
  const patch: MaterializedRuntimeBoardPatch = {
    currentBoard: runtimeBoard.board,
    currentBoardPath: runtimeBoard.boardPath,
    isBoardTempPath: runtimeBoard.isBoardTempPath,
    selectedItemId: runtimeBoard.board.lastOpenedItemId,
    previewUrls: Object.fromEntries(
      Object.entries(runtimeBoard.previews).map(([itemId, entry]) => [itemId, entry.dataUrl])
    ),
    managedSnapshots: Object.fromEntries(
      Object.entries(runtimeBoard.managedSnapshots).map(([itemId, snapshot]) => [
        itemId,
        cloneProjectSnapshot(snapshot),
      ])
    ),
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
    pendingDirtyTilesByItem: {},
    pendingDirtyTilePayloadsByItem: {},
    itemSyncStatuses: preserveNavigationState ? state.itemSyncStatuses : {},
    sutuSession: runtimeBoard.sutuSession,
    pendingResizeSync: preserveNavigationState ? state.pendingResizeSync : null,
    canvasEntryState: preserveNavigationState ? state.canvasEntryState : 'idle',
    canvasHydrationSessionId: preserveNavigationState ? state.canvasHydrationSessionId : null,
    canvasHydrationError: preserveNavigationState ? state.canvasHydrationError : null,
    returnCommitState: preserveNavigationState ? state.returnCommitState : 'idle',
    returnCommitItemId: preserveNavigationState ? state.returnCommitItemId : null,
    returnCommitError: preserveNavigationState ? state.returnCommitError : null,
  };
  if (!preserveNavigationState) {
    patch.appMode = 'artboard-browse';
  }
  return patch;
}
