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
import {
  buildCurrentProjectDirtyTilePayloadSnapshot,
  buildCurrentProjectSnapshot,
  cloneProjectSnapshot,
} from '@/artboard/projectBridge';
import { getCanvasDirtyTileSnapshot } from '@/stores/canvasDirtyTiles';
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
import {
  getCachedDesktopCanvasProjectData,
  getCachedDesktopManagedSnapshot,
  primeDesktopCanvasProjectDataCache,
  primeDesktopManagedSnapshotCache,
  type CachedDesktopCanvasProjectData,
} from '@/artboard/snapshotCache';
import { applySnapshotToBoard } from '@/artboard/runtimeSnapshot';
import {
  canPrepareCanvasSnapshot,
  getCanvasFlattenedImageDisplayCanvas,
} from '@/stores/fileCanvasExport';
import {
  beginReturnTransition,
  isReturnGenerationCurrent,
  releaseReturnCaptureLease,
  retainReturnRetry,
  setReturnPhase,
  settleReturnCommit,
  waitForReturnCaptureLease,
  type ArtboardReturnGeneration,
  type ArtboardReturnRuntimeState,
} from '@/artboard/returnRuntime';
import {
  canReuseResidentCanvasSession,
  invalidateResidentCanvasSession,
  setResidentCanvasSessionState,
} from '@/artboard/residentCanvasSession';
import {
  captureCanvasEntryRevisionToken,
  isCanvasEntryRevisionUnchanged,
  type CanvasEntryRevisionToken,
} from '@/artboard/canvasEntryRevision';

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
  returnRuntimeState?: ArtboardReturnRuntimeState | null;
  canvasEntryRevisionTokens?: Record<string, CanvasEntryRevisionToken>;
  dirtyOwnershipGenerations?: Record<string, number>;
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

function omitRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function getReturnRuntimePatch(
  token: ArtboardReturnGeneration,
  phase: ArtboardReturnRuntimeState['phase'],
  error: string | null = null,
  startedAtMs = performance.now()
): ArtboardReturnRuntimeState {
  return {
    generation: token.generation,
    boardId: token.boardId,
    itemId: token.itemId,
    phase,
    startedAtMs,
    error,
  };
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
  const blockedState = args.get();
  if (!blockedState.currentBoard || !args.selectedItem) return false;
  await waitForReturnCaptureLease();
  const state = args.get();
  const board = state.currentBoard;
  const selectedItem = args.selectedItem;
  if (!board || !selectedItem) {
    return false;
  }
  if (selectedItem.source.ownership !== 'managed') {
    return false;
  }
  const enterFlowId = startArtboardFlow('enter-canvas', {
    board_id: board.boardId,
    item_id: selectedItem.id,
  });
  if (!canReuseResidentCanvasSession({ boardId: board.boardId, itemId: selectedItem.id })) {
    invalidateResidentCanvasSession();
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
      const current = args.get();
      if (current.canvasEntryState === 'ready') {
        args.set({
          canvasEntryRevisionTokens: {
            ...(current.canvasEntryRevisionTokens ?? {}),
            [refreshedItem.id]: captureCanvasEntryRevisionToken({
              pendingResizeGeneration: null,
            }),
          },
        });
      }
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
  markArtboardFlow(enterFlowId, 'mode-switched', {
    cache_state: warmProjectData?.cacheState ?? 'cold',
    cache_source: warmProjectData?.cacheSource ?? 'desktop-file',
  });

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
  const token = beginReturnTransition(board.boardId, item.id);
  if (!token) return false;
  setResidentCanvasSessionState(board.boardId, item.id, 'leased-for-return');
  const runtime = getCurrentRuntimeKind();
  const finishReturnPerf = startArtboardPerf('return to board total', {
    item_id: item.id,
  });
  const returnFlowId = startArtboardFlow('return-to-board', {
    board_id: board.boardId,
    item_id: item.id,
  });
  const entryToken = state.canvasEntryRevisionTokens?.[item.id];
  const currentRevisionToken = captureCanvasEntryRevisionToken({
    pendingResizeGeneration: state.pendingResizeSync ? token.generation : null,
  });
  const isZeroChange = Boolean(
    entryToken &&
    !canPrepareCanvasSnapshot() &&
    isCanvasEntryRevisionUnchanged(entryToken, currentRevisionToken)
  );
  args.set({
    appMode: 'artboard-browse',
    selectedItemId: item.id,
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'ready',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    returnRuntimeState: getReturnRuntimePatch(token, 'transitioning'),
  });

  void persistRecentBoardReference({
    runtime,
    boardPath: args.get().currentBoardPath,
    boardId: board.boardId,
    linkedSession: null,
  });

  markArtboardFlow(returnFlowId, 'artboard-selectable', {
    status: 'success',
    path: 'runtime-snapshot',
    canvas_entry_state: 'ready',
    return_commit_state: 'capturing',
  });
  finishReturnPerf({ status: 'transitioned', path: 'background-snapshot' });

  if (isZeroChange) {
    releaseReturnCaptureLease(token);
    setResidentCanvasSessionState(token.boardId, token.itemId, 'ready');
    args.set({ returnRuntimeState: null });
    finishArtboardFlow(returnFlowId, 'zero-change-settled', {
      status: 'success',
      return_path: 'zero-change',
      generation: token.generation,
    });
    settleReturnCommit(token);
    return true;
  }

  const runCommit = async (): Promise<void> => {
    let capturePublished = false;
    try {
      setReturnPhase(token, 'capturing');
      if (isReturnGenerationCurrent(token)) {
        args.set({
          returnRuntimeState: getReturnRuntimePatch(
            token,
            'capturing',
            null,
            args.get().returnRuntimeState?.startedAtMs
          ),
        });
      }
      const displayCanvas = await getCanvasFlattenedImageDisplayCanvas();
      if (displayCanvas && isReturnGenerationCurrent(token)) {
        args.set({
          displayPreviewCanvases: {
            ...args.get().displayPreviewCanvases,
            [item.id]: displayCanvas,
          },
        });
        markArtboardFlow(returnFlowId, 'preview-head-published', {
          generation: token.generation,
          return_path: 'dirty',
        });
      }
      const dirtyTiles = getCanvasDirtyTileSnapshot();
      const dirtyTilePayload =
        Object.keys(dirtyTiles).length > 0
          ? await buildCurrentProjectDirtyTilePayloadSnapshot(dirtyTiles)
          : {};
      const snapshot = await buildCurrentProjectSnapshot({
        includeThumbnail: true,
        includeFlattenedImage: true,
        includeLayerPngBytes: true,
        flattenedCompositeCanvas: displayCanvas,
        previousSnapshot: args.get().managedSnapshots[item.id],
        previousLayerBitmapRevisions: entryToken?.layerBitmapRevisions,
      });
      releaseReturnCaptureLease(token);
      setResidentCanvasSessionState(token.boardId, token.itemId, 'ready');
      if (!isReturnGenerationCurrent(token)) return;
      const latestBoard = args.get().currentBoard;
      if (!latestBoard || latestBoard.boardId !== token.boardId) return;
      const latestItem = latestBoard.items.find((candidate) => candidate.id === token.itemId);
      if (!latestItem) return;
      const { nextBoard, previewUrl } = applySnapshotToBoard({
        board: latestBoard,
        item: latestItem,
        snapshot,
        pendingResizeSync: state.pendingResizeSync,
      });
      args.set({
        currentBoard: nextBoard,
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
        previewUrls: { ...args.get().previewUrls, [item.id]: previewUrl },
        persistedPreviewDataUrls: {
          ...args.get().persistedPreviewDataUrls,
          [item.id]: previewUrl,
        },
        displayPreviewCanvases: omitRecordKey(args.get().displayPreviewCanvases, item.id),
        dirtyManagedItemIds: { ...args.get().dirtyManagedItemIds, [item.id]: true },
        dirtyPreviewItemIds: { ...args.get().dirtyPreviewItemIds, [item.id]: true },
        dirtyOwnershipGenerations: {
          ...(args.get().dirtyOwnershipGenerations ?? {}),
          [item.id]: token.generation,
        },
        pendingDirtyTilesByItem: {
          ...args.get().pendingDirtyTilesByItem,
          ...(Object.keys(dirtyTiles).length > 0 ? { [item.id]: dirtyTiles } : {}),
        },
        pendingDirtyTilePayloadsByItem: {
          ...args.get().pendingDirtyTilePayloadsByItem,
          ...(Object.keys(dirtyTilePayload).length > 0 ? { [item.id]: dirtyTilePayload } : {}),
        },
        returnRuntimeState: getReturnRuntimePatch(
          token,
          'persisting',
          null,
          args.get().returnRuntimeState?.startedAtMs
        ),
      });
      capturePublished = true;
      setReturnPhase(token, 'persisting');
      const persisted = await args.persistCurrentBoardState('dirty', 'internal');
      if (!persisted) throw new Error('[artboard] Background return persist was not accepted');
      if (!isReturnGenerationCurrent(token)) return;
      if (args.get().dirtyOwnershipGenerations?.[item.id] !== token.generation) return;
      markArtboardFlow(returnFlowId, 'durable-persist-settled', {
        generation: token.generation,
        status: 'success',
      });
      args.set({
        itemSyncStatuses: omitRecordKey(args.get().itemSyncStatuses, item.id),
        returnRuntimeState: null,
      });
      finishArtboardFlow(returnFlowId, 'durable-persist-settled', {
        generation: token.generation,
        status: 'success',
      });
      settleReturnCommit(token);
    } catch (error) {
      releaseReturnCaptureLease(token);
      invalidateResidentCanvasSession();
      if (!isReturnGenerationCurrent(token)) return;
      const message = error instanceof Error ? error.message : String(error);
      setReturnPhase(token, 'retrying', message);
      args.set({
        itemSyncStatuses: {
          ...args.get().itemSyncStatuses,
          [item.id]: { state: 'unsynced', error: message, updatedAtMs: Date.now() },
        },
        returnRuntimeState: getReturnRuntimePatch(
          token,
          'retrying',
          message,
          args.get().returnRuntimeState?.startedAtMs
        ),
      });
      finishArtboardFlow(returnFlowId, 'return-commit-failed', {
        generation: token.generation,
        status: 'failed',
        error: message,
      });
      if (capturePublished) {
        retainReturnRetry(token, async () => {
          const persisted = await args.persistCurrentBoardState('dirty', 'internal');
          if (!persisted) {
            throw new Error('[artboard] Background return retry was not accepted');
          }
          if (!isReturnGenerationCurrent(token)) return;
          args.set({
            itemSyncStatuses: omitRecordKey(args.get().itemSyncStatuses, item.id),
            returnRuntimeState: null,
          });
          settleReturnCommit(token);
        });
      }
      args.schedulePersistRetry();
      console.error(
        `[artboard] return commit failed for ${item.id} generation ${token.generation}`,
        error
      );
    }
  };
  void runCommit();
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
