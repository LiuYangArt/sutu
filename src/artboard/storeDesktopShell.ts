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
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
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

export function materializeDesktopBoardShell(args: {
  get: () => DesktopShellStoreState;
  set: (partial: DesktopShellStorePatch) => void;
  runtimeBoard: ArtboardRuntimeBoardState;
}): void {
  args.set(buildMaterializedRuntimeBoardPatch(args.runtimeBoard, args.get()));
}
