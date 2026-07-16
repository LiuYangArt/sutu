import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDesktopSnapshotWriteMode,
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
} from '@/artboard/types';
import {
  toUint8Array,
  type LayerImageLoadPayload,
  type ProjectDataV2,
} from '@/platform/formats/types';
import {
  getCurrentRuntimeKind,
  loadWebManagedObjectSnapshot,
  persistRecentBoardReference,
} from '@/artboard/persistence';
import { buildCurrentProjectSnapshot, cloneProjectSnapshot } from '@/artboard/projectBridge';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
  type ResolvedCanvasProjectData,
} from '@/artboard/linkedCanvasSession';
import { finishArtboardFlow, startArtboardFlow, startArtboardPerf } from '@/artboard/perf';
import {
  getCachedDesktopCanvasProjectData,
  getCachedDesktopManagedSnapshot,
  primeDesktopCanvasProjectDataCache,
  primeDesktopManagedSnapshotCache,
  type CachedDesktopCanvasProjectData,
} from '@/artboard/snapshotCache';
import { applySnapshotToBoard } from '@/artboard/runtimeSnapshot';

interface ArtboardStoreCanvasState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  managedSnapshots: Record<string, ProjectDataV2>;
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  selectedItemId: string | null;
}

interface PersistCurrentBoardStateFn {
  (
    writeMode: ArtboardDesktopSnapshotWriteMode,
    trigger: 'internal' | 'explicit' | 'autosave'
  ): Promise<boolean>;
}

function persistBoardStateWithRetry(args: {
  persistCurrentBoardState: PersistCurrentBoardStateFn;
  schedulePersistRetry: () => void;
  errorMessage: string;
}): void {
  void args
    .persistCurrentBoardState('dirty', 'internal')
    .then((persisted) => {
      if (!persisted) {
        args.schedulePersistRetry();
      }
    })
    .catch((error) => {
      console.error(args.errorMessage, error);
      args.schedulePersistRetry();
    });
}

function hasProjectSnapshotRasterPayload(projectData: ProjectDataV2): boolean {
  return projectData.layers.some((layer) => (toUint8Array(layer.layerPngBytes)?.length ?? 0) > 0);
}
function cacheManagedSnapshotInStore(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
  boardPath: string | null;
  itemId: string;
  projectData: ProjectDataV2;
}): void {
  const latestState = args.get();
  args.set({
    managedSnapshots: {
      ...latestState.managedSnapshots,
      [args.itemId]: cloneProjectSnapshot(args.projectData),
    },
  });
  if (args.boardPath && hasProjectSnapshotRasterPayload(args.projectData)) {
    primeDesktopManagedSnapshotCache(args.boardPath, args.itemId, args.projectData);
  }
}

function cloneCanvasProjectCacheEntry(args: {
  projectData: ProjectDataV2;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}): CachedDesktopCanvasProjectData {
  return {
    projectData: cloneProjectSnapshot(args.projectData),
    layerImagePayloads: args.layerImagePayloads
      ? structuredClone(args.layerImagePayloads)
      : undefined,
    benchmarkSessionId: args.benchmarkSessionId,
  };
}

function cacheCanvasProjectInStore(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
  boardPath: string | null;
  itemId: string;
  projectData: ProjectDataV2;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}): void {
  const latestState = args.get();
  args.set({
    canvasProjectDataCache: {
      ...latestState.canvasProjectDataCache,
      [args.itemId]: cloneCanvasProjectCacheEntry(args),
    },
  });
  if (!args.boardPath) {
    return;
  }
  primeDesktopCanvasProjectDataCache({
    boardPath: args.boardPath,
    itemId: args.itemId,
    projectData: args.projectData,
    layerImagePayloads: args.layerImagePayloads,
    benchmarkSessionId: args.benchmarkSessionId,
  });
}

function resolveWarmCanvasProjectData(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
  boardPath: string | null;
  item: ArtboardItemV1;
  sourcePath: string | null;
}): ResolvedCanvasProjectData | null {
  const cachedCanvasProjectInStore = args.get().canvasProjectDataCache[args.item.id];
  if (cachedCanvasProjectInStore) {
    return {
      projectData: cloneProjectSnapshot(cachedCanvasProjectInStore.projectData),
      projectFilePath: args.sourcePath,
      sourceKind: 'memory',
      cacheState: 'warm',
      cacheSource: 'store-canvas-project',
      layerImagePayloads: cachedCanvasProjectInStore.layerImagePayloads
        ? structuredClone(cachedCanvasProjectInStore.layerImagePayloads)
        : undefined,
      benchmarkSessionId: cachedCanvasProjectInStore.benchmarkSessionId,
    };
  }

  const cachedSnapshot = args.get().managedSnapshots[args.item.id];
  if (cachedSnapshot) {
    if (args.boardPath && hasProjectSnapshotRasterPayload(cachedSnapshot)) {
      primeDesktopManagedSnapshotCache(args.boardPath, args.item.id, cachedSnapshot);
    }
    return {
      projectData: cloneProjectSnapshot(cachedSnapshot),
      projectFilePath: args.sourcePath,
      sourceKind: 'memory',
      cacheState: 'warm',
      cacheSource: 'store-managed-snapshot',
    };
  }

  if (!args.boardPath) {
    return null;
  }

  const cachedCanvasProject = getCachedDesktopCanvasProjectData(args.boardPath, args.item.id);
  if (cachedCanvasProject) {
    return {
      projectData: cachedCanvasProject.projectData,
      projectFilePath: args.sourcePath,
      sourceKind: 'memory',
      cacheState: 'warm',
      cacheSource: 'desktop-canvas-project',
      layerImagePayloads: cachedCanvasProject.layerImagePayloads,
      benchmarkSessionId: cachedCanvasProject.benchmarkSessionId,
    };
  }

  const cachedDesktopSnapshot = getCachedDesktopManagedSnapshot(args.boardPath, args.item.id);
  if (cachedDesktopSnapshot) {
    cacheManagedSnapshotInStore({
      get: args.get,
      set: args.set,
      boardPath: args.boardPath,
      itemId: args.item.id,
      projectData: cachedDesktopSnapshot,
    });
    return {
      projectData: cachedDesktopSnapshot,
      projectFilePath: args.sourcePath,
      sourceKind: 'memory',
      cacheState: 'warm',
      cacheSource: 'desktop-managed-snapshot',
    };
  }

  return null;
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

  args.cancelPendingAutosave();
  args.set({
    canvasHydrationError: null,
  });

  const refreshedItem =
    state.currentBoard?.items.find((item) => item.id === selectedItem.id) ?? selectedItem;
  const sourcePath = null;
  const sourceWebObjectId = refreshedItem.source.webObjectId ?? null;
  const boardPath = args.get().currentBoardPath;
  let backgroundPersistStarted = false;
  const startBackgroundPersist = () => {
    if (backgroundPersistStarted) {
      return;
    }
    backgroundPersistStarted = true;
    persistBoardStateWithRetry({
      persistCurrentBoardState: args.persistCurrentBoardState,
      schedulePersistRetry: args.schedulePersistRetry,
      errorMessage: '[artboard] background board persist during enter failed',
    });
  };
  const warmProjectData = resolveWarmCanvasProjectData({
    get: args.get,
    set: args.set,
    boardPath,
    item: refreshedItem,
    sourcePath,
  });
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
    initialProjectData: warmProjectData,
    onHydrationSettled: () => {
      startBackgroundPersist();
    },
    resolveProjectData: async () => {
      const cachedCanvasProjectInStore = args.get().canvasProjectDataCache[refreshedItem.id];
      if (cachedCanvasProjectInStore) {
        return {
          projectData: cloneProjectSnapshot(cachedCanvasProjectInStore.projectData),
          projectFilePath: sourcePath,
          sourceKind: 'memory' as const,
          cacheState: 'warm' as const,
          cacheSource: 'store-canvas-project' as const,
          layerImagePayloads: cachedCanvasProjectInStore.layerImagePayloads
            ? structuredClone(cachedCanvasProjectInStore.layerImagePayloads)
            : undefined,
          benchmarkSessionId: cachedCanvasProjectInStore.benchmarkSessionId,
        };
      }

      const cachedSnapshot = args.get().managedSnapshots[refreshedItem.id];
      if (cachedSnapshot) {
        if (boardPath && hasProjectSnapshotRasterPayload(cachedSnapshot)) {
          primeDesktopManagedSnapshotCache(boardPath, refreshedItem.id, cachedSnapshot);
        }
        return {
          projectData: cloneProjectSnapshot(cachedSnapshot),
          projectFilePath: sourcePath,
          sourceKind: 'memory' as const,
          cacheState: 'warm' as const,
          cacheSource: 'store-managed-snapshot' as const,
        };
      }

      if (boardPath) {
        const cachedCanvasProject = getCachedDesktopCanvasProjectData(boardPath, refreshedItem.id);
        if (cachedCanvasProject) {
          return {
            projectData: cachedCanvasProject.projectData,
            projectFilePath: sourcePath,
            sourceKind: 'memory' as const,
            cacheState: 'warm' as const,
            cacheSource: 'desktop-canvas-project' as const,
            layerImagePayloads: cachedCanvasProject.layerImagePayloads,
            benchmarkSessionId: cachedCanvasProject.benchmarkSessionId,
          };
        }

        const cachedDesktopSnapshot = getCachedDesktopManagedSnapshot(boardPath, refreshedItem.id);
        if (cachedDesktopSnapshot) {
          cacheManagedSnapshotInStore({
            get: args.get,
            set: args.set,
            boardPath,
            itemId: refreshedItem.id,
            projectData: cachedDesktopSnapshot,
          });
          return {
            projectData: cachedDesktopSnapshot,
            projectFilePath: sourcePath,
            sourceKind: 'memory' as const,
            cacheState: 'warm' as const,
            cacheSource: 'desktop-managed-snapshot' as const,
          };
        }
      }

      if (sourceWebObjectId) {
        const projectData = await loadWebManagedObjectSnapshot(sourceWebObjectId);
        if (!projectData) {
          return null;
        }
        cacheManagedSnapshotInStore({
          get: args.get,
          set: args.set,
          boardPath,
          itemId: refreshedItem.id,
          projectData,
        });
        cacheCanvasProjectInStore({
          get: args.get,
          set: args.set,
          boardPath,
          itemId: refreshedItem.id,
          projectData,
          benchmarkSessionId: projectData.benchmark?.sessionId,
        });
        return {
          projectData,
          projectFilePath: sourcePath,
          sourceKind: 'memory' as const,
          cacheState: 'cold' as const,
          cacheSource: 'store-managed-snapshot' as const,
        };
      }
      return null;
    },
  });
  finishModeSwitchPerf({ status: 'success' });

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
  const finishReturnPerf = startArtboardPerf('return to board total', {
    item_id: item.id,
  });
  const returnFlowId = startArtboardFlow('return-to-board', {
    board_id: board.boardId,
    item_id: item.id,
  });
  const snapshot = await buildCurrentProjectSnapshot({
    includeThumbnail: true,
    // Artboard card preview must keep using the full-resolution flattened image.
    // Thumbnail is only a fallback and must never become the default return payload again.
    includeFlattenedImage: true,
    includeLayerPngBytes: true,
  });
  const { nextBoard, previewUrl } = applySnapshotToBoard({
    board,
    item,
    snapshot,
    pendingResizeSync: state.pendingResizeSync,
  });

  args.set({
    appMode: 'artboard-browse',
    currentBoard: nextBoard,
    selectedItemId: item.id,
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    managedSnapshots: {
      ...args.get().managedSnapshots,
      [item.id]: cloneProjectSnapshot(snapshot),
    },
    canvasProjectDataCache: {
      ...args.get().canvasProjectDataCache,
      [item.id]: cloneCanvasProjectCacheEntry({
        projectData: snapshot,
        benchmarkSessionId: snapshot.benchmark?.sessionId,
      }),
    },
    previewUrls: {
      ...args.get().previewUrls,
      [item.id]: previewUrl,
    },
    persistedPreviewDataUrls: {
      ...args.get().persistedPreviewDataUrls,
      [item.id]: previewUrl,
    },
    dirtyManagedItemIds: {
      ...args.get().dirtyManagedItemIds,
      [item.id]: true,
    },
    dirtyPreviewItemIds: {
      ...args.get().dirtyPreviewItemIds,
      [item.id]: true,
    },
  });

  void persistRecentBoardReference({
    runtime,
    boardPath: args.get().currentBoardPath,
    boardId: nextBoard.boardId,
    linkedSession: null,
  });

  persistBoardStateWithRetry({
    persistCurrentBoardState: args.persistCurrentBoardState,
    schedulePersistRetry: args.schedulePersistRetry,
    errorMessage: '[artboard] deferred runtime persist after return failed',
  });

  finishArtboardFlow(returnFlowId, 'artboard-selectable', {
    status: 'success',
    path: 'runtime-snapshot',
    canvas_entry_state: 'idle',
    return_commit_state: 'idle',
  });
  finishReturnPerf({ status: 'success', path: 'runtime-snapshot' });
  return true;
}

export async function captureLinkedCanvasSnapshotAction(args: {
  get: () => ArtboardStoreCanvasState;
  set: (partial: Partial<ArtboardStoreCanvasState>) => void;
}): Promise<boolean> {
  const state = args.get();
  const board = state.currentBoard;
  const linkedSession = state.linkedSession;
  if (!board || !linkedSession) return false;
  const item = board.items.find((candidate) => candidate.id === linkedSession.itemId);
  if (!item) return false;

  const snapshot = await buildCurrentProjectSnapshot({
    includeThumbnail: true,
    includeFlattenedImage: true,
    includeLayerPngBytes: true,
  });
  const { nextBoard, previewUrl } = applySnapshotToBoard({
    board,
    item,
    snapshot,
    pendingResizeSync: state.pendingResizeSync,
  });
  const latestState = args.get();
  args.set({
    currentBoard: nextBoard,
    managedSnapshots: {
      ...latestState.managedSnapshots,
      [item.id]: cloneProjectSnapshot(snapshot),
    },
    canvasProjectDataCache: {
      ...latestState.canvasProjectDataCache,
      [item.id]: cloneCanvasProjectCacheEntry({
        projectData: snapshot,
        benchmarkSessionId: snapshot.benchmark?.sessionId,
      }),
    },
    previewUrls: { ...latestState.previewUrls, [item.id]: previewUrl },
    persistedPreviewDataUrls: {
      ...latestState.persistedPreviewDataUrls,
      [item.id]: previewUrl,
    },
    dirtyManagedItemIds: { ...latestState.dirtyManagedItemIds, [item.id]: true },
    dirtyPreviewItemIds: { ...latestState.dirtyPreviewItemIds, [item.id]: true },
    pendingResizeSync: null,
  });
  return true;
}
