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
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';

interface MaterializeRuntimeBoardBaseState {
  linkedSession: ArtboardLinkedSessionState | null;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  managedSnapshots: ArtboardRuntimeBoardState['managedSnapshots'];
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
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
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  managedSnapshots: ArtboardRuntimeBoardState['managedSnapshots'];
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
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
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
  sutuSession: ArtboardSutuSessionState | null;
}

function buildPreviewUrls(runtimeBoard: ArtboardRuntimeBoardState): Record<string, string> {
  return Object.fromEntries(
    Object.entries(runtimeBoard.previews).map(([itemId, entry]) => [itemId, entry.dataUrl])
  );
}

function buildPersistedPreviewDataUrls(
  runtimeBoard: ArtboardRuntimeBoardState
): Record<string, string> {
  return buildPreviewUrls(runtimeBoard);
}

function cloneManagedSnapshots(
  snapshots: ArtboardRuntimeBoardState['managedSnapshots']
): ArtboardRuntimeBoardState['managedSnapshots'] {
  return Object.fromEntries(
    Object.entries(snapshots).map(([itemId, snapshot]) => [itemId, cloneProjectSnapshot(snapshot)])
  );
}

export function buildMaterializedRuntimeBoardPatch(
  runtimeBoard: ArtboardRuntimeBoardState,
  state: MaterializeRuntimeBoardBaseState,
  options: MaterializeRuntimeBoardOptions = {}
): MaterializedRuntimeBoardPatch {
  const preserveNavigationState = options.preserveNavigationState === true;
  const runtimePreviewUrls = buildPreviewUrls(runtimeBoard);
  const runtimePersistedPreviewDataUrls = buildPersistedPreviewDataUrls(runtimeBoard);
  const nextPreviewUrls = preserveNavigationState
    ? {
        ...runtimePreviewUrls,
        ...state.previewUrls,
      }
    : runtimePreviewUrls;
  const nextPersistedPreviewDataUrls = preserveNavigationState
    ? {
        ...runtimePersistedPreviewDataUrls,
        ...state.persistedPreviewDataUrls,
      }
    : runtimePersistedPreviewDataUrls;
  const nextDisplayPreviewCanvases = preserveNavigationState ? state.displayPreviewCanvases : {};
  const nextManagedSnapshots = cloneManagedSnapshots(
    preserveNavigationState
      ? {
          ...runtimeBoard.managedSnapshots,
          ...state.managedSnapshots,
        }
      : runtimeBoard.managedSnapshots
  );
  const preservedSelectedItemId = preserveNavigationState
    ? state.selectedItemId
    : runtimeBoard.board.lastOpenedItemId;
  const patch: MaterializedRuntimeBoardPatch = {
    currentBoard: preserveNavigationState
      ? {
          ...runtimeBoard.board,
          lastOpenedItemId: preservedSelectedItemId,
        }
      : runtimeBoard.board,
    currentBoardPath: runtimeBoard.boardPath,
    isBoardTempPath: runtimeBoard.isBoardTempPath,
    selectedItemId: preservedSelectedItemId,
    previewUrls: nextPreviewUrls,
    persistedPreviewDataUrls: nextPersistedPreviewDataUrls,
    displayPreviewCanvases: nextDisplayPreviewCanvases,
    managedSnapshots: nextManagedSnapshots,
    canvasProjectDataCache: preserveNavigationState ? state.canvasProjectDataCache : {},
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
    returnCommitSessionId: preserveNavigationState ? state.returnCommitSessionId : null,
    returnCommitError: preserveNavigationState ? state.returnCommitError : null,
  };
  if (!preserveNavigationState) {
    patch.appMode = 'artboard-browse';
  }
  return patch;
}
