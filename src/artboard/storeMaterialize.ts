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
import { cloneProjectSnapshot } from '@/artboard/projectBridge';
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';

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
  workspaceDirtyItemIds: Record<string, true>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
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

function cloneManagedSnapshots(
  snapshots: ArtboardRuntimeBoardState['managedSnapshots']
): ArtboardRuntimeBoardState['managedSnapshots'] {
  return Object.fromEntries(
    Object.entries(snapshots).map(([itemId, snapshot]) => [itemId, cloneProjectSnapshot(snapshot)])
  );
}

/**
 * Replace the in-memory board with a freshly loaded runtime board (open, restore, checkpoint).
 * Saves must not go through here: they settle against the live store instead.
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
    persistedPreviewDataUrls: { ...previewUrls },
    displayPreviewCanvases: {},
    managedSnapshots: cloneManagedSnapshots(runtimeBoard.managedSnapshots),
    canvasProjectDataCache: {},
    workspaceDirtyItemIds: {},
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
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
