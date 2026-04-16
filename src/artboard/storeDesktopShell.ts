import { hydrateDesktopBoardPreviews, isSutuBoardPath } from '@/artboard/persistence';
import { buildMaterializedRuntimeBoardPatch } from '@/artboard/storeMaterialize';
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';
import type {
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardLinkedSessionState,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
  ArtboardReturnCommitState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
} from '@/artboard/types';

interface DesktopShellStoreState {
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  managedSnapshots: ArtboardRuntimeBoardState['managedSnapshots'];
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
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

interface DesktopShellStorePatch extends Partial<DesktopShellStoreState> {}

export async function hydrateDesktopBoardPreviewsInBackground(args: {
  get: () => DesktopShellStoreState;
  set: (partial: DesktopShellStorePatch) => void;
  boardPath: string;
  board: ArtboardDocumentV1;
}): Promise<void> {
  try {
    const previews = await hydrateDesktopBoardPreviews(args.boardPath, args.board);
    const state = args.get();
    const currentBoard = state.currentBoard;
    if (!currentBoard) return;
    if (state.currentBoardPath !== args.boardPath || currentBoard.boardId !== args.board.boardId) {
      return;
    }
    const validItemIds = new Set(currentBoard.items.map((item) => item.id));
    const nextPreviewUrls = { ...state.previewUrls };
    for (const [itemId, entry] of Object.entries(previews)) {
      if (!validItemIds.has(itemId)) continue;
      nextPreviewUrls[itemId] = entry.dataUrl;
    }
    args.set({ previewUrls: nextPreviewUrls });
  } catch (error) {
    console.warn('[artboard] background preview hydration failed', error);
  }
}

export function materializeDesktopBoardShell(args: {
  get: () => DesktopShellStoreState;
  set: (partial: DesktopShellStorePatch) => void;
  runtimeBoard: ArtboardRuntimeBoardState;
}): void {
  args.set(buildMaterializedRuntimeBoardPatch(args.runtimeBoard, args.get()));
  if (!args.runtimeBoard.boardPath || isSutuBoardPath(args.runtimeBoard.boardPath)) {
    return;
  }
  void hydrateDesktopBoardPreviewsInBackground({
    get: args.get,
    set: args.set,
    boardPath: args.runtimeBoard.boardPath,
    board: args.runtimeBoard.board,
  });
}
