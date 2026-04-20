import { useDocumentStore } from '@/stores/document';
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
  ArtboardReturnCommitState,
} from '@/artboard/types';
import {
  toUint8Array,
  type LayerImageLoadPayload,
  type ProjectDataV2,
} from '@/platform/formats/types';
import {
  getCurrentRuntimeKind,
  isSutuBoardPath,
  loadManagedSnapshotTransportFromSutuBoard,
  persistRecentBoardReference,
} from '@/artboard/persistence';
import { cloneProjectSnapshot, loadProjectSnapshotFromDesktopPath } from '@/artboard/projectBridge';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
  type ResolvedCanvasProjectData,
} from '@/artboard/linkedCanvasSession';
import {
  finishArtboardFlow,
  markArtboardFlow,
  startArtboardFlow,
  startArtboardPerf,
} from '@/artboard/perf';
import { canUseReturnFastPath, startBackgroundReturnCommit } from '@/artboard/returnCommit';
import {
  getCachedDesktopCanvasProjectData,
  getCachedDesktopManagedSnapshot,
  primeDesktopCanvasProjectDataCache,
  primeDesktopManagedSnapshotCache,
  type CachedDesktopCanvasProjectData,
} from '@/artboard/snapshotCache';
import { getCanvasDirtyTileSnapshot } from '@/stores/canvasDirtyTiles';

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
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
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

function hasProjectSnapshotRasterPayload(projectData: ProjectDataV2): boolean {
  return projectData.layers.some((layer) => (toUint8Array(layer.layerPngBytes)?.length ?? 0) > 0);
}
function countDirtyTiles(snapshot: ArtboardManagedDirtyTileSnapshot | null | undefined): number {
  if (!snapshot) {
    return 0;
  }
  return Object.values(snapshot).reduce((count, tiles) => count + tiles.length, 0);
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
  runtime: ReturnType<typeof getCurrentRuntimeKind>;
  boardPath: string | null;
  item: ArtboardItemV1;
  sourcePath: string | null;
  shouldUseSutuTransport: boolean;
}): ResolvedCanvasProjectData | null {
  const cachedCanvasProjectInStore = args.get().canvasProjectDataCache[args.item.id];
  if (
    cachedCanvasProjectInStore &&
    (!args.shouldUseSutuTransport ||
      cachedCanvasProjectInStore.layerImagePayloads ||
      hasProjectSnapshotRasterPayload(cachedCanvasProjectInStore.projectData))
  ) {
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
  if (
    cachedSnapshot &&
    (!args.shouldUseSutuTransport || hasProjectSnapshotRasterPayload(cachedSnapshot))
  ) {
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

  if (args.runtime !== 'tauri' || !args.boardPath) {
    return null;
  }

  const cachedCanvasProject = getCachedDesktopCanvasProjectData(args.boardPath, args.item.id);
  if (
    cachedCanvasProject &&
    (!args.shouldUseSutuTransport ||
      cachedCanvasProject.layerImagePayloads ||
      hasProjectSnapshotRasterPayload(cachedCanvasProject.projectData))
  ) {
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
  if (
    cachedDesktopSnapshot &&
    (!args.shouldUseSutuTransport || hasProjectSnapshotRasterPayload(cachedDesktopSnapshot))
  ) {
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
  const sourcePath = refreshedItem.source.path ?? null;
  const sourceWebObjectId = refreshedItem.source.webObjectId ?? null;
  const runtime = getCurrentRuntimeKind();
  const boardPath = args.get().currentBoardPath;
  const shouldUseSutuTransport = runtime === 'tauri' && !!boardPath && isSutuBoardPath(boardPath);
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
      .persistCurrentBoardState(shouldWriteManagedSnapshot ? 'dirty' : 'none', 'internal')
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
  const warmProjectData = resolveWarmCanvasProjectData({
    get: args.get,
    set: args.set,
    runtime,
    boardPath,
    item: refreshedItem,
    sourcePath,
    shouldUseSutuTransport,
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
      if (
        cachedCanvasProjectInStore &&
        (!shouldUseSutuTransport ||
          cachedCanvasProjectInStore.layerImagePayloads ||
          hasProjectSnapshotRasterPayload(cachedCanvasProjectInStore.projectData))
      ) {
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
      if (
        cachedSnapshot &&
        (!shouldUseSutuTransport || hasProjectSnapshotRasterPayload(cachedSnapshot))
      ) {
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

      if (runtime === 'tauri' && boardPath) {
        const cachedCanvasProject = getCachedDesktopCanvasProjectData(boardPath, refreshedItem.id);
        if (
          cachedCanvasProject &&
          (!shouldUseSutuTransport ||
            cachedCanvasProject.layerImagePayloads ||
            hasProjectSnapshotRasterPayload(cachedCanvasProject.projectData))
        ) {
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
        if (
          cachedDesktopSnapshot &&
          (!shouldUseSutuTransport || hasProjectSnapshotRasterPayload(cachedDesktopSnapshot))
        ) {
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

      if (runtime === 'tauri' && boardPath && isSutuBoardPath(boardPath)) {
        const transport = await loadManagedSnapshotTransportFromSutuBoard(
          boardPath,
          refreshedItem.id
        );
        if (transport) {
          cacheManagedSnapshotInStore({
            get: args.get,
            set: args.set,
            boardPath,
            itemId: refreshedItem.id,
            projectData: transport.projectShell,
          });
          cacheCanvasProjectInStore({
            get: args.get,
            set: args.set,
            boardPath,
            itemId: refreshedItem.id,
            projectData: transport.projectShell,
            layerImagePayloads: transport.rasterLayers,
            benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
          });
          return {
            projectData: transport.projectShell,
            projectFilePath: sourcePath,
            sourceKind: 'disk' as const,
            cacheState: 'cold' as const,
            cacheSource: 'sutu-transport' as const,
            layerImagePayloads: transport.rasterLayers,
            benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
          };
        }
      }

      if (runtime === 'tauri' && sourcePath) {
        const projectData = await loadProjectSnapshotFromDesktopPath(sourcePath);
        cacheCanvasProjectInStore({
          get: args.get,
          set: args.set,
          boardPath,
          itemId: refreshedItem.id,
          projectData,
          benchmarkSessionId: projectData.benchmark?.sessionId,
        });
        if (boardPath) {
          primeDesktopManagedSnapshotCache(boardPath, refreshedItem.id, projectData);
        }
        return {
          projectData,
          projectFilePath: sourcePath,
          sourceKind: 'disk' as const,
          cacheState: 'cold' as const,
          cacheSource: 'desktop-file' as const,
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
  const documentState = useDocumentStore.getState();
  const finishReturnPerf = startArtboardPerf('return to board total', {
    item_id: item.id,
  });
  const returnFlowId = startArtboardFlow('return-to-board', {
    board_id: board.boardId,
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
      returnCommitSessionId: null,
      returnCommitError: null,
    });
    void persistRecentBoardReference({
      runtime,
      boardPath: args.get().currentBoardPath,
      boardId: args.get().currentBoard?.boardId ?? null,
      linkedSession: null,
    });
    finishArtboardFlow(returnFlowId, 'artboard-selectable', {
      status: 'success',
      path: 'fast',
      canvas_entry_state: 'idle',
      return_commit_state: 'idle',
    });
    finishReturnPerf({ status: 'success', path: 'fast' });
    return true;
  }

  const dirtyTileSnapshot = getCanvasDirtyTileSnapshot();
  const dirtyTileCount = countDirtyTiles(dirtyTileSnapshot);
  const finishModeSwitchPerf = startArtboardPerf('return click -> mode switch', {
    item_id: item.id,
  });
  const finishPreviewReadyPerf = startArtboardPerf('return click -> preview refreshed in memory', {
    item_id: item.id,
  });
  args.set({
    appMode: 'artboard-browse',
    currentBoard: {
      ...board,
      lastOpenedItemId: item.id,
    },
    selectedItemId: item.id,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    returnCommitState: 'building-snapshot',
    returnCommitItemId: item.id,
    returnCommitSessionId: returnFlowId,
    returnCommitError: null,
  });
  finishModeSwitchPerf({ status: 'success' });
  markArtboardFlow(returnFlowId, 'mode-switch-complete', {
    path: 'background',
    canvas_entry_state: 'idle',
    return_commit_state: 'building-snapshot',
    dirty_tile_count: dirtyTileCount,
    dirty_tile_layer_count: Object.keys(dirtyTileSnapshot).length,
    dirty_tile_item_count: dirtyTileCount > 0 ? 1 : 0,
  });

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
    returnCommitSessionId: returnFlowId,
    dirtyTileSnapshot,
    pendingResizeSync: state.pendingResizeSync,
    scheduleDeferredPersist: args.schedulePersistRetry,
    perfFlowId: returnFlowId,
    finishPreviewReadyPerf,
  });
  return true;
}
