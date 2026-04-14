import { useDocumentStore } from '@/stores/document';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDesktopSnapshotWriteMode,
  ArtboardDocumentV1,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardItemSyncStatusMap,
  ArtboardResizeSyncState,
  ArtboardReturnCommitState,
} from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';
import {
  getCurrentRuntimeKind,
  isSutuBoardPath,
  loadManagedSnapshotFromSutuBoard,
  persistRecentBoardReference,
} from '@/artboard/persistence';
import {
  buildCurrentProjectSnapshot,
  cloneProjectSnapshot,
  loadProjectSnapshotFromDesktopPath,
} from '@/artboard/projectBridge';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
} from '@/artboard/linkedCanvasSession';
import { startArtboardPerf } from '@/artboard/perf';
import { canUseReturnFastPath, startBackgroundReturnCommit } from '@/artboard/returnCommit';
import { getCanvasDirtyTileSnapshot } from '@/stores/canvasDirtyTiles';

interface ArtboardStoreCanvasState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  managedSnapshots: Record<string, ProjectDataV2>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitError: string | null;
  previewUrls: Record<string, string>;
  selectedItemId: string | null;
}

interface PersistCurrentBoardStateFn {
  (writeMode: ArtboardDesktopSnapshotWriteMode, trigger: 'internal' | 'explicit'): Promise<boolean>;
}
async function buildReturnSnapshotBeforeModeSwitch(itemId: string): Promise<ProjectDataV2> {
  const finishSnapshotBuildPerf = startArtboardPerf('return click -> prebuild snapshot', {
    item_id: itemId,
  });
  const snapshot = await buildCurrentProjectSnapshot({
    includeThumbnail: true,
    includeFlattenedImage: false,
  });
  console.info('[artboard-save-debug] prebuilt return snapshot before mode switch', {
    itemId,
    width: snapshot.width,
    height: snapshot.height,
    layerCount: snapshot.layers.length,
  });
  finishSnapshotBuildPerf({ layer_count: snapshot.layers.length });
  return snapshot;
}

export async function enterSelectedCanvasAction(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
  selectedItem: ArtboardItemV1 | null;
  persistCurrentBoardState: PersistCurrentBoardStateFn;
  cancelPendingAutosave: () => void;
  schedulePersistRetry: () => void;
}): Promise<boolean> {
  const state = args.get();
  const board = state.currentBoard;
  const selectedItem = args.selectedItem;
  if (!board || !selectedItem) {
    return false;
  }
  if (selectedItem.source.ownership !== 'managed') {
    return false;
  }
  if (state.returnCommitState !== 'idle') {
    return false;
  }

  args.cancelPendingAutosave();
  args.set({
    canvasHydrationError: null,
  });

  const refreshedItem =
    state.currentBoard?.items.find((item) => item.id === selectedItem.id) ?? selectedItem;
  const sourcePath = refreshedItem.source.path ?? null;
  const sourceWebObjectId = refreshedItem.source.webObjectId ?? null;
  const runtime = getCurrentRuntimeKind();
  const boardPath = args.get().currentBoardPath;
  const shouldDeferBackgroundPersist =
    runtime === 'tauri' &&
    Boolean(boardPath && isSutuBoardPath(boardPath)) &&
    !args.get().managedSnapshots[refreshedItem.id];
  let backgroundPersistStarted = false;
  const startBackgroundPersist = () => {
    if (runtime !== 'tauri' || backgroundPersistStarted) {
      return;
    }
    backgroundPersistStarted = true;
    const latestState = args.get();
    const shouldWriteManagedSnapshot =
      latestState.isBoardTempPath ||
      !refreshedItem.source.path ||
      Boolean(latestState.dirtyManagedItemIds[refreshedItem.id]);
    void args
      .persistCurrentBoardState(shouldWriteManagedSnapshot ? 'all' : 'none', 'internal')
      .then((persisted) => {
        if (!persisted) {
          args.schedulePersistRetry();
        }
      })
      .catch((error) => {
        console.error('[artboard] background board persist during enter failed', error);
        args.schedulePersistRetry();
      });
  };
  const linkedSession = createArtboardLinkedSession({
    boardId: board.boardId,
    boardPath,
    itemId: refreshedItem.id,
    viewport: args.get().currentBoard?.viewport ?? board.viewport,
    selectedItemId: refreshedItem.id,
    storageKind: board.storageKind,
    sourcePath,
    sourceWebObjectId,
    sourceFormat: refreshedItem.source.format,
    isBoardTempPath: args.get().isBoardTempPath,
  });
  const finishModeSwitchPerf = startArtboardPerf('enter click -> mode switch', {
    item_id: refreshedItem.id,
  });
  activateLinkedCanvasEntry({
    get: args.get,
    set: args.set,
    item: refreshedItem,
    linkedSession,
    sourcePath,
    resolveProjectData: async () => {
      const cachedSnapshot = args.get().managedSnapshots[refreshedItem.id];
      if (cachedSnapshot) {
        return {
          projectData: cloneProjectSnapshot(cachedSnapshot),
          projectFilePath: sourcePath,
          sourceKind: 'memory' as const,
        };
      }

      if (runtime === 'tauri' && boardPath && isSutuBoardPath(boardPath)) {
        try {
          const projectData = await loadManagedSnapshotFromSutuBoard(boardPath, refreshedItem.id);
          if (projectData) {
            const latestState = args.get();
            args.set({
              managedSnapshots: {
                ...latestState.managedSnapshots,
                [refreshedItem.id]: cloneProjectSnapshot(projectData),
              },
            });
            return {
              projectData,
              projectFilePath: sourcePath,
              sourceKind: 'disk' as const,
            };
          }
        } finally {
          if (shouldDeferBackgroundPersist) {
            startBackgroundPersist();
          }
        }
      }

      if (runtime === 'tauri' && sourcePath) {
        const projectData = await loadProjectSnapshotFromDesktopPath(sourcePath);
        return {
          projectData,
          projectFilePath: sourcePath,
          sourceKind: 'disk' as const,
        };
      }
      return null;
    },
  });
  finishModeSwitchPerf({ status: 'success' });

  if (!shouldDeferBackgroundPersist) {
    startBackgroundPersist();
  }

  void persistRecentBoardReference({
    runtime: getCurrentRuntimeKind(),
    boardPath: args.get().currentBoardPath,
    boardId: args.get().currentBoard?.boardId ?? null,
    linkedSession,
  });
  return true;
}

export async function returnToBoardAction(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
  persistCurrentBoardState: PersistCurrentBoardStateFn;
  schedulePersistRetry: () => void;
}): Promise<boolean> {
  const state = args.get();
  const board = state.currentBoard;
  const linkedSession = state.linkedSession;
  if (!board || !linkedSession) {
    return false;
  }
  const item = board.items.find((candidate) => candidate.id === linkedSession.itemId);
  if (!item) {
    return false;
  }
  const runtime = getCurrentRuntimeKind();
  const documentState = useDocumentStore.getState();
  const finishReturnPerf = startArtboardPerf('return to board total', {
    item_id: item.id,
  });
  if (
    canUseReturnFastPath({
      isDirty: documentState.isDirty,
      pendingResizeSync: state.pendingResizeSync,
      documentWidth: documentState.width,
      documentHeight: documentState.height,
      documentDpi: documentState.dpi,
      item,
    })
  ) {
    args.set({
      appMode: 'artboard-browse',
      currentBoard: {
        ...board,
        viewport: linkedSession.viewport,
        lastOpenedItemId: item.id,
      },
      selectedItemId: item.id,
      linkedSession: null,
      pendingResizeSync: null,
      canvasEntryState: 'idle',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
      returnCommitState: 'idle',
      returnCommitItemId: null,
      returnCommitError: null,
    });
    void persistRecentBoardReference({
      runtime,
      boardPath: args.get().currentBoardPath,
      boardId: args.get().currentBoard?.boardId ?? null,
      linkedSession: null,
    });
    finishReturnPerf({ status: 'success', path: 'fast' });
    return true;
  }

  const dirtyTileSnapshot = getCanvasDirtyTileSnapshot();
  const initialSnapshot = await buildReturnSnapshotBeforeModeSwitch(item.id);

  const finishModeSwitchPerf = startArtboardPerf('return click -> mode switch', {
    item_id: item.id,
  });
  args.set({
    appMode: 'artboard-browse',
    currentBoard: {
      ...board,
      viewport: linkedSession.viewport,
      lastOpenedItemId: item.id,
    },
    selectedItemId: item.id,
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    returnCommitState: 'building-snapshot',
    returnCommitItemId: item.id,
    returnCommitError: null,
  });
  finishModeSwitchPerf({ status: 'success' });

  void persistRecentBoardReference({
    runtime,
    boardPath: args.get().currentBoardPath,
    boardId: args.get().currentBoard?.boardId ?? null,
    linkedSession: null,
  });

  void startBackgroundReturnCommit({
    get: args.get,
    set: args.set,
    runtime,
    boardId: board.boardId,
    itemId: item.id,
    linkedSession,
    dirtyTileSnapshot,
    pendingResizeSync: state.pendingResizeSync,
    persistBoard: async () => ({
      saved: await args.persistCurrentBoardState('all', 'internal'),
    }),
    initialSnapshot,
    schedulePersistRetry: args.schedulePersistRetry,
  });
  return true;
}
