import type { SaveWebBoardRuntimeOptions } from '@/artboard/persistence';
import type {
  ArtboardDesktopSnapshotWriteMode,
  ArtboardDocumentV1,
  ArtboardRuntimeBoardState,
} from '@/artboard/types';

export function createWebRuntimeBoardState(args: {
  board: ArtboardDocumentV1;
  boardPath: string | null;
  persistedPreviewDataUrls: Record<string, string>;
  managedSnapshots: ArtboardRuntimeBoardState['managedSnapshots'];
}): ArtboardRuntimeBoardState {
  return {
    board: args.board,
    boardPath: args.boardPath,
    isBoardTempPath: false,
    previews: Object.fromEntries(
      Object.entries(args.persistedPreviewDataUrls).map(([itemId, dataUrl]) => [
        itemId,
        { itemId, dataUrl },
      ])
    ),
    managedSnapshots: args.managedSnapshots,
    sutuSession: null,
  };
}

export function resolveWebRuntimeSaveOptions(args: {
  writeMode: ArtboardDesktopSnapshotWriteMode;
  workspaceDirtyItemIds: Record<string, true>;
}): SaveWebBoardRuntimeOptions | undefined {
  if (args.writeMode === 'all') {
    return undefined;
  }
  if (args.writeMode === 'none') {
    return { managedSnapshotItemIdsToPersist: [] };
  }
  return {
    managedSnapshotItemIdsToPersist: Object.keys(args.workspaceDirtyItemIds),
  };
}
