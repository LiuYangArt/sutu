import { create } from 'zustand';
import { save } from '@/platform/adapter';
import { resolveBackgroundFillColor } from '@/appBridgeShared';
import type { ResizeCanvasOptions } from '@/stores/document';
import {
  useSettingsStore,
  type NewFileBackgroundPreset,
  type NewFileOrientation,
} from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardDesktopSnapshotWriteMode,
  ArtboardItemSyncStatusMap,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
  ArtboardViewportState,
} from '@/artboard/types';
import {
  deleteWebManagedObject,
  getCurrentRuntimeKind,
  importDesktopBoardRuntimeToWorkspace,
  isSutuBoardPath,
  loadPersistedArtboardSession,
  loadWebBoardRuntime,
  persistRecentBoardReference,
  saveDesktopBoardRuntime,
  saveWebBoardRuntime,
} from '@/artboard/persistence';
import { cloneProjectSnapshot, createBlankProjectSnapshot } from '@/artboard/projectBridge';
import { resolveStartupArtboardAppMode } from '@/artboard/startup';
import { getCanvasHydrationErrorMessage } from '@/artboard/canvasEntry';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
} from '@/artboard/linkedCanvasSession';
import { startArtboardPerf } from '@/artboard/perf';
import { enterSelectedCanvasAction, returnToBoardAction } from '@/artboard/storeCanvasNavigation';
import {
  clampBoardScale,
  clampItemScale,
  createEmptyBoard,
  createId,
  createManagedItem,
  replaceItem,
  resolvePreviewDataUrl,
  roundBoardValue,
} from '@/artboard/utils';
import { buildMaterializedRuntimeBoardPatch } from '@/artboard/storeMaterialize';
import {
  listSutuCheckpoints,
  loadSutuCheckpointRuntime,
  type SutuCheckpointSummary,
} from '@/artboard/sutuCheckpoints';
import {
  enqueueArtboardPersistJob,
  getArtboardPersistQueueStats,
  type ArtboardPersistTrigger,
} from '@/artboard/persistQueue';
import { clearArtboardAutosaveTimer, scheduleArtboardAutosave } from '@/artboard/storeAutosave';
import { getDirtySaveDesktopBoardRuntimeOptions } from '@/artboard/desktopSaveOptions';
import {
  createWebRuntimeBoardState,
  resolveWebRuntimeSaveOptions,
} from '@/artboard/webRuntimeSave';
import { resolveSutuCheckpointReason } from '@/artboard/sutuCheckpointPreference';
import { type CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';

import {
  getBoardScreenCenter,
  getNextCanvasName,
  getSelectedArtboardItem,
  shouldPromptForDesktopBoardSave,
} from '@/artboard/storeUtils';
const DESKTOP_BOARD_FILE_NAME = 'untitled-artboard.sutu';
const DESKTOP_BOARD_FILE_FILTERS = [{ name: 'Sutu Workspace', extensions: ['sutu'] }];
interface WorkspaceSize {
  width: number;
  height: number;
}

interface ArtboardCreateCanvasOptions {
  width: number;
  height: number;
  backgroundPreset: NewFileBackgroundPreset;
  presetId: string | null;
  orientation: NewFileOrientation;
}
type ArtboardSaveTrigger = ArtboardPersistTrigger;
interface ArtboardState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  managedSnapshots: Record<string, ReturnType<typeof cloneProjectSnapshot>>;
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  sutuSession: ArtboardSutuSessionState | null;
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
  pendingDeleteItemId: string | null;
  workspaceSize: WorkspaceSize;
  isLoading: boolean;
  isSaving: boolean;
  setAppMode: (mode: AppMode) => void;
  setWorkspaceSize: (size: WorkspaceSize) => void;
  createNewArtboard: () => Promise<boolean>;
  saveCurrentBoard: (
    saveAs?: boolean,
    writeMode?: ArtboardDesktopSnapshotWriteMode,
    trigger?: ArtboardSaveTrigger
  ) => Promise<boolean>;
  listCurrentBoardCheckpoints: () => Promise<SutuCheckpointSummary[]>;
  restoreCurrentBoardCheckpoint: (checkpointId: string) => Promise<boolean>;
  openBoardFromPath: (path: string) => Promise<boolean>;
  restoreOnStartup: () => Promise<boolean>;
  setViewport: (viewport: ArtboardViewportState) => void;
  panViewport: (deltaX: number, deltaY: number) => void;
  zoomViewport: (scale: number, centerX: number, centerY: number) => void;
  selectItem: (itemId: string | null) => void;
  createCanvasFromBoard: () => Promise<boolean>;
  createCanvasFromBoardWithOptions: (options: ArtboardCreateCanvasOptions) => Promise<boolean>;
  updateItemTransform: (itemId: string, transform: Partial<ArtboardItemV1['transform']>) => void;
  toggleSnap: () => void;
  toggleGrid: () => void;
  requestDeleteSelected: () => void;
  cancelDeleteSelected: () => void;
  deleteSelected: () => Promise<boolean>;
  enterSelectedCanvas: () => Promise<boolean>;
  returnToBoard: () => Promise<boolean>;
  recordResizeSync: (
    options: ResizeCanvasOptions,
    previousWidth: number,
    previousHeight: number
  ) => void;
  clearLinkedSession: () => Promise<void>;
}

function mergeDirtyRecord(current: Record<string, true>, itemIds: string[]): Record<string, true> {
  if (itemIds.length === 0) return current;
  const next = { ...current };
  for (const itemId of itemIds) {
    next[itemId] = true;
  }
  return next;
}
function omitDirtyRecord(
  current: Record<string, true>,
  itemIds: Iterable<string>
): Record<string, true> {
  const next = { ...current };
  for (const itemId of itemIds) {
    delete next[itemId];
  }
  return next;
}
function omitItemSyncStatuses(
  current: ArtboardItemSyncStatusMap,
  itemIds: Iterable<string>
): ArtboardItemSyncStatusMap {
  const next = { ...current };
  for (const itemId of itemIds) {
    delete next[itemId];
  }
  return next;
}

function getArtboardDeleteTarget(args: {
  currentBoard: ArtboardDocumentV1 | null;
  selectedItemId: string | null;
  pendingDeleteItemId: string | null;
}): ArtboardItemV1 | null {
  return getSelectedArtboardItem({
    currentBoard: args.currentBoard,
    selectedItemId: args.pendingDeleteItemId ?? args.selectedItemId,
  });
}

function materializeRuntimeBoard(
  set: (partial: Partial<ArtboardState>) => void,
  runtimeBoard: ArtboardRuntimeBoardState,
  state: Pick<
    ArtboardState,
    | 'linkedSession'
    | 'selectedItemId'
    | 'previewUrls'
    | 'persistedPreviewDataUrls'
    | 'displayPreviewCanvases'
    | 'managedSnapshots'
    | 'canvasProjectDataCache'
    | 'pendingDirtyTilesByItem'
    | 'pendingDirtyTilePayloadsByItem'
    | 'pendingResizeSync'
    | 'itemSyncStatuses'
    | 'canvasEntryState'
    | 'canvasHydrationSessionId'
    | 'canvasHydrationError'
    | 'sutuSession'
  >,
  options?: { preserveNavigationState?: boolean }
): void {
  set(buildMaterializedRuntimeBoardPatch(runtimeBoard, state, options));
}

function cloneCanvasProjectCacheEntry(
  entry: CachedDesktopCanvasProjectData
): CachedDesktopCanvasProjectData {
  return {
    projectData: cloneProjectSnapshot(entry.projectData),
    layerImagePayloads: entry.layerImagePayloads
      ? structuredClone(entry.layerImagePayloads)
      : undefined,
    benchmarkSessionId: entry.benchmarkSessionId,
  };
}

function shouldPreserveNavigationState(
  state: Pick<ArtboardState, 'linkedSession' | 'appMode'>
): boolean {
  return (
    state.linkedSession !== null ||
    state.appMode === 'canvas-edit' ||
    state.appMode === 'artboard-inline-edit'
  );
}

async function createCanvasOnBoard(
  get: () => ArtboardState,
  set: (partial: Partial<ArtboardState>) => void,
  args: {
    width: number;
    height: number;
    dpi: number;
    backgroundPreset: NewFileBackgroundPreset;
    persistLastUsed?: ArtboardCreateCanvasOptions;
  }
): Promise<boolean> {
  const state = get();
  const board = state.currentBoard;
  if (!board) return false;

  const currentToolBackground = useToolStore.getState().backgroundColor;
  const fillColor = resolveBackgroundFillColor(args.backgroundPreset, currentToolBackground);
  const snapshot = await createBlankProjectSnapshot({
    width: args.width,
    height: args.height,
    dpi: args.dpi,
    fillColor,
  });
  const center = getBoardScreenCenter({
    workspaceSize: state.workspaceSize,
    currentBoard: state.currentBoard,
  });
  const item = createManagedItem({
    name: getNextCanvasName(board),
    width: args.width,
    height: args.height,
    dpi: args.dpi,
    x: roundBoardValue(center.x - args.width * 0.5),
    y: roundBoardValue(center.y - args.height * 0.5),
    runtime: 'web-managed',
    webObjectId: createId('canvasObject'),
  });

  set({
    currentBoard: {
      ...board,
      items: [...board.items, item],
      lastOpenedItemId: item.id,
    },
    selectedItemId: item.id,
    previewUrls: {
      ...state.previewUrls,
      [item.id]: resolvePreviewDataUrl({
        snapshot,
        fallbackTitle: item.name,
        width: args.width,
        height: args.height,
        backgroundColor: fillColor,
      }),
    },
    persistedPreviewDataUrls: {
      ...state.persistedPreviewDataUrls,
      [item.id]: resolvePreviewDataUrl({
        snapshot,
        fallbackTitle: item.name,
        width: args.width,
        height: args.height,
        backgroundColor: fillColor,
      }),
    },
    managedSnapshots: {
      ...state.managedSnapshots,
      [item.id]: cloneProjectSnapshot(snapshot),
    },
    canvasProjectDataCache: {
      ...state.canvasProjectDataCache,
      [item.id]: cloneCanvasProjectCacheEntry({
        projectData: snapshot,
        benchmarkSessionId: snapshot.benchmark?.sessionId,
      }),
    },
    dirtyManagedItemIds: mergeDirtyRecord(state.dirtyManagedItemIds, [item.id]),
    dirtyPreviewItemIds: mergeDirtyRecord(state.dirtyPreviewItemIds, [item.id]),
  });

  if (args.persistLastUsed) {
    useSettingsStore.getState().setNewFileLastUsed(args.persistLastUsed);
  }

  scheduleArtboardAutosave({ get, writeMode: 'all' });
  return true;
}

async function persistCurrentBoardStateNow(
  get: () => ArtboardState,
  set: (partial: Partial<ArtboardState>) => void,
  saveAs: boolean,
  writeMode: ArtboardDesktopSnapshotWriteMode = 'all',
  trigger: ArtboardSaveTrigger = 'explicit'
): Promise<boolean> {
  const state = get();
  if (!state.currentBoard) return false;
  const runtime = getCurrentRuntimeKind();
  const finishPersistPerf = startArtboardPerf('persist board total', {
    runtime,
    trigger,
    write_mode: writeMode,
    queue_before: getArtboardPersistQueueStats(),
    board_path: state.currentBoardPath,
  });
  set({ isSaving: true });
  try {
    let runtimeBoard = await saveWebBoardRuntime(
      createWebRuntimeBoardState({
        board: state.currentBoard,
        boardPath: state.currentBoardPath,
        persistedPreviewDataUrls: state.persistedPreviewDataUrls,
        managedSnapshots: state.managedSnapshots,
      }),
      resolveWebRuntimeSaveOptions({
        writeMode,
        dirtyManagedItemIds: state.dirtyManagedItemIds,
      })
    );

    let exportedBoardPath = state.currentBoardPath;
    let exportedSutuSession = null;

    if (runtime === 'tauri' && trigger === 'explicit') {
      let targetPath = exportedBoardPath;
      const shouldPrompt = shouldPromptForDesktopBoardSave({
        saveAs,
        targetPath,
        isBoardTempPath: false,
        trigger,
      });
      if (shouldPrompt) {
        targetPath = await save({
          title: 'Export Workspace',
          filters: DESKTOP_BOARD_FILE_FILTERS,
          defaultPath: targetPath ?? DESKTOP_BOARD_FILE_NAME,
        });
      }
      if (!targetPath) {
        set({ isSaving: false });
        finishPersistPerf({
          status: 'cancelled',
          reason: 'missing-target-path',
          queue_after: getArtboardPersistQueueStats(),
        });
        return false;
      }

      const explicitSaveWriteMode: Exclude<ArtboardDesktopSnapshotWriteMode, 'none'> =
        saveAs === true || shouldPrompt === true || targetPath !== state.currentBoardPath
          ? 'all'
          : 'dirty';
      const isSutuTarget = isSutuBoardPath(targetPath);
      const checkpointReason = resolveSutuCheckpointReason({
        isSutuTarget,
        enableSutuInternalCheckpoints:
          useSettingsStore.getState().general.enableSutuInternalCheckpoints,
        trigger,
      });
      const exportedRuntimeBoard = await saveDesktopBoardRuntime(
        {
          ...runtimeBoard,
          boardPath: targetPath,
          isBoardTempPath: false,
        },
        targetPath,
        false,
        {
          managedSnapshotWriteMode: explicitSaveWriteMode,
          previewWriteMode: explicitSaveWriteMode,
          ...getDirtySaveDesktopBoardRuntimeOptions(state),
          checkpointReason,
          keepCheckpointCount: useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit,
        }
      );
      exportedBoardPath = targetPath;
      exportedSutuSession = exportedRuntimeBoard.sutuSession;
      runtimeBoard = {
        ...runtimeBoard,
        boardPath: targetPath,
      };
    }

    const liveState = get();
    materializeRuntimeBoard(set, runtimeBoard, liveState, {
      preserveNavigationState: shouldPreserveNavigationState(liveState),
    });
    await persistRecentBoardReference({
      runtime,
      boardPath: exportedBoardPath,
      boardId: runtimeBoard.board.boardId,
      linkedSession: get().linkedSession,
    });
    const boardItemIds = state.currentBoard.items.map((item) => item.id);
    set({
      isSaving: false,
      currentBoardPath: exportedBoardPath,
      isBoardTempPath: false,
      sutuSession: exportedSutuSession,
      dirtyManagedItemIds: {},
      dirtyPreviewItemIds: {},
      pendingDirtyTilesByItem: {},
      pendingDirtyTilePayloadsByItem: {},
      itemSyncStatuses: omitItemSyncStatuses(state.itemSyncStatuses, boardItemIds),
    });
    finishPersistPerf({
      status: 'success',
      runtime,
      board_id: runtimeBoard.board.boardId,
      target_path: exportedBoardPath,
      queue_after: getArtboardPersistQueueStats(),
    });
    return true;
  } catch (error) {
    console.error('[artboard] save failed', error);
    set({ isSaving: false });
    finishPersistPerf({
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      queue_after: getArtboardPersistQueueStats(),
    });
    return false;
  }
}
const initialPersistedArtboardSession = loadPersistedArtboardSession();

async function persistCurrentBoardState(
  get: () => ArtboardState,
  set: (partial: Partial<ArtboardState>) => void,
  saveAs: boolean,
  writeMode: ArtboardDesktopSnapshotWriteMode = 'all',
  trigger: ArtboardSaveTrigger = 'explicit'
): Promise<boolean> {
  return await enqueueArtboardPersistJob(
    { saveAs, writeMode, trigger },
    async (job) =>
      await persistCurrentBoardStateNow(get, set, job.saveAs, job.writeMode, job.trigger)
  );
}

async function deleteBoardItemById(
  get: () => ArtboardState,
  set: (partial: Partial<ArtboardState>) => void,
  itemId: string
): Promise<boolean> {
  const state = get();
  const board = state.currentBoard;
  const selectedItem = board?.items.find((item) => item.id === itemId) ?? null;
  if (!board || !selectedItem) {
    if (state.pendingDeleteItemId === itemId) {
      set({ pendingDeleteItemId: null });
    }
    return false;
  }
  if (selectedItem.source.ownership === 'managed' && selectedItem.source.webObjectId) {
    await deleteWebManagedObject(selectedItem.source.webObjectId);
  }
  const nextItems = board.items.filter((item) => item.id !== selectedItem.id);
  const nextSelectedItemId = nextItems[nextItems.length - 1]?.id ?? null;
  const nextPreviewUrls = { ...state.previewUrls };
  delete nextPreviewUrls[selectedItem.id];
  const nextPersistedPreviewDataUrls = { ...state.persistedPreviewDataUrls };
  delete nextPersistedPreviewDataUrls[selectedItem.id];
  const nextDisplayPreviewCanvases = { ...state.displayPreviewCanvases };
  delete nextDisplayPreviewCanvases[selectedItem.id];
  const nextManagedSnapshots = { ...state.managedSnapshots };
  delete nextManagedSnapshots[selectedItem.id];
  const nextCanvasProjectDataCache = { ...state.canvasProjectDataCache };
  delete nextCanvasProjectDataCache[selectedItem.id];
  set({
    currentBoard: {
      ...board,
      items: nextItems,
      lastOpenedItemId: nextSelectedItemId,
    },
    selectedItemId: nextSelectedItemId,
    previewUrls: nextPreviewUrls,
    persistedPreviewDataUrls: nextPersistedPreviewDataUrls,
    displayPreviewCanvases: nextDisplayPreviewCanvases,
    managedSnapshots: nextManagedSnapshots,
    canvasProjectDataCache: nextCanvasProjectDataCache,
    dirtyManagedItemIds: omitDirtyRecord(state.dirtyManagedItemIds, [selectedItem.id]),
    dirtyPreviewItemIds: omitDirtyRecord(state.dirtyPreviewItemIds, [selectedItem.id]),
    itemSyncStatuses: omitItemSyncStatuses(state.itemSyncStatuses, [selectedItem.id]),
    pendingDeleteItemId: null,
  });
  scheduleArtboardAutosave({ get, writeMode: 'none' });
  return true;
}

export const useArtboardStore = create<ArtboardState>((set, get) => ({
  appMode: resolveStartupArtboardAppMode(initialPersistedArtboardSession),
  currentBoard: null,
  currentBoardPath: null,
  isBoardTempPath: false,
  selectedItemId: null,
  previewUrls: {},
  persistedPreviewDataUrls: {},
  displayPreviewCanvases: {},
  managedSnapshots: {},
  canvasProjectDataCache: {},
  sutuSession: null,
  dirtyManagedItemIds: {},
  dirtyPreviewItemIds: {},
  pendingDirtyTilesByItem: {},
  pendingDirtyTilePayloadsByItem: {},
  itemSyncStatuses: {},
  linkedSession: null,
  pendingResizeSync: null,
  canvasEntryState: 'ready',
  canvasHydrationSessionId: null,
  canvasHydrationError: null,
  pendingDeleteItemId: null,
  workspaceSize: { width: 0, height: 0 },
  isLoading: false,
  isSaving: false,
  setAppMode: (mode) => set({ appMode: mode }),
  setWorkspaceSize: (size) => {
    set({
      workspaceSize: {
        width: Math.max(0, Math.round(size.width)),
        height: Math.max(0, Math.round(size.height)),
      },
    });
  },
  createNewArtboard: async () => {
    clearArtboardAutosaveTimer();
    const board = createEmptyBoard('web-managed');
    set({
      appMode: 'artboard-browse',
      currentBoard: board,
      currentBoardPath: null,
      isBoardTempPath: false,
      selectedItemId: null,
      previewUrls: {},
      persistedPreviewDataUrls: {},
      displayPreviewCanvases: {},
      managedSnapshots: {},
      canvasProjectDataCache: {},
      sutuSession: null,
      dirtyManagedItemIds: {},
      dirtyPreviewItemIds: {},
      pendingDirtyTilesByItem: {},
      pendingDirtyTilePayloadsByItem: {},
      itemSyncStatuses: {},
      linkedSession: null,
      pendingResizeSync: null,
      canvasEntryState: 'idle',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
    });
    const saved = await persistCurrentBoardState(get, set, false, 'none', 'internal');
    if (!saved) {
      scheduleArtboardAutosave({ get, writeMode: 'none' });
    }
    return true;
  },
  saveCurrentBoard: async (saveAs = false, writeMode = 'all', trigger = 'internal') => {
    clearArtboardAutosaveTimer();
    return await persistCurrentBoardState(get, set, saveAs, writeMode, trigger);
  },
  listCurrentBoardCheckpoints: async () => {
    const state = get();
    if (
      getCurrentRuntimeKind() !== 'tauri' ||
      !state.currentBoardPath ||
      !isSutuBoardPath(state.currentBoardPath)
    ) {
      return [];
    }
    return (await listSutuCheckpoints(state.currentBoardPath)).filter(
      (checkpoint) => checkpoint.reason === 'manual-save-sync' || checkpoint.reason === 'autosave'
    );
  },
  restoreCurrentBoardCheckpoint: async (checkpointId) => {
    const state = get();
    if (
      getCurrentRuntimeKind() !== 'tauri' ||
      !state.currentBoardPath ||
      !isSutuBoardPath(state.currentBoardPath)
    ) {
      return false;
    }

    set({ isLoading: true });
    try {
      const runtimeBoard = await loadSutuCheckpointRuntime({
        boardPath: state.currentBoardPath,
        checkpointId,
        session: state.sutuSession,
        isBoardTempPath: state.isBoardTempPath,
      });
      if (!runtimeBoard) {
        set({ isLoading: false });
        return false;
      }
      materializeRuntimeBoard(set, runtimeBoard, state);
      const saved = await persistCurrentBoardState(get, set, false, 'all', 'internal');
      set({ isLoading: false });
      return saved;
    } catch (error) {
      console.error('[artboard] restore sutu checkpoint failed', error);
      set({ isLoading: false });
      return false;
    }
  },
  openBoardFromPath: async (path) => {
    set({ isLoading: true });
    try {
      const runtimeBoard = await importDesktopBoardRuntimeToWorkspace(path);
      materializeRuntimeBoard(set, runtimeBoard, get());
      await persistRecentBoardReference({
        runtime: 'tauri',
        boardPath: path,
        boardId: runtimeBoard.board.boardId,
        linkedSession: null,
      });
      set({
        isLoading: false,
        linkedSession: null,
        currentBoardPath: path,
        isBoardTempPath: false,
        sutuSession: null,
      });

      return true;
    } catch (error) {
      console.error('[artboard] open desktop board failed', error);
      set({ isLoading: false });
      return false;
    }
  },
  restoreOnStartup: async () => {
    const runtime = getCurrentRuntimeKind();
    const session = loadPersistedArtboardSession();
    const finishStartupRestorePerf = startArtboardPerf('startup restore total', { runtime });
    try {
      if (session.linkedSession?.boardId) {
        const runtimeBoard = await loadWebBoardRuntime(session.linkedSession.boardId);
        materializeRuntimeBoard(
          set,
          {
            ...runtimeBoard,
            boardPath:
              runtime === 'tauri' ? session.linkedSession.boardPath : runtimeBoard.boardPath,
          },
          get()
        );
        if (runtime === 'tauri') {
          set({
            currentBoardPath: session.linkedSession.boardPath,
            isBoardTempPath: false,
            sutuSession: null,
          });
        }

        const linked = session.linkedSession;
        const item = runtimeBoard.board.items.find((candidate) => candidate.id === linked.itemId);
        if (item) {
          const linkedSession = createArtboardLinkedSession({
            boardId: linked.boardId,
            boardPath: runtime === 'tauri' ? linked.boardPath : null,
            itemId: linked.itemId,
            viewport: linked.viewport,
            selectedItemId: linked.selectedItemId,
            storageKind: runtimeBoard.board.storageKind,
            sourcePath: null,
            sourceWebObjectId: item.source.webObjectId ?? linked.sourceWebObjectId,
            sourceFormat: linked.sourceFormat,
            isBoardTempPath: false,
          });
          activateLinkedCanvasEntry({
            get,
            set,
            item,
            linkedSession,
            sourcePath: null,
            resolveProjectData: async () => {
              const cachedSnapshot =
                get().managedSnapshots[item.id] ?? runtimeBoard.managedSnapshots[item.id];
              if (!cachedSnapshot) {
                return null;
              }
              return {
                projectData: cloneProjectSnapshot(cachedSnapshot),
                projectFilePath: null,
                sourceKind: 'memory',
                cacheState: 'warm',
                cacheSource: 'startup-memory',
              };
            },
          });
          finishStartupRestorePerf({ status: 'success', mode: 'linked-canvas' });
          return true;
        }

        finishStartupRestorePerf({ status: 'success', mode: 'artboard-fallback' });
        return true;
      }

      const recentBoardId = session.recentBoardId ?? session.recentWebBoardId;
      if (recentBoardId) {
        const runtimeBoard = await loadWebBoardRuntime(recentBoardId);
        materializeRuntimeBoard(
          set,
          {
            ...runtimeBoard,
            boardPath:
              runtime === 'tauri' ? session.recentDesktopBoardPath : runtimeBoard.boardPath,
          },
          get()
        );
        if (runtime === 'tauri') {
          set({
            currentBoardPath: session.recentDesktopBoardPath,
            isBoardTempPath: false,
            sutuSession: null,
          });
        }
        finishStartupRestorePerf({ status: 'success', mode: 'recent-board' });
        return true;
      }

      if (runtime === 'tauri' && session.recentDesktopBoardPath) {
        const runtimeBoard = await importDesktopBoardRuntimeToWorkspace(
          session.recentDesktopBoardPath
        );
        materializeRuntimeBoard(set, runtimeBoard, get());
        set({
          currentBoardPath: session.recentDesktopBoardPath,
          isBoardTempPath: false,
          sutuSession: null,
        });
        await persistRecentBoardReference({
          runtime: 'tauri',
          boardPath: session.recentDesktopBoardPath,
          boardId: runtimeBoard.board.boardId,
          linkedSession: null,
        });
        finishStartupRestorePerf({ status: 'success', mode: 'recent-import' });
        return true;
      }

      finishStartupRestorePerf({ status: 'miss' });
      return false;
    } catch (error) {
      if (get().currentBoard) {
        set({
          appMode: 'artboard-browse',
          linkedSession: null,
          canvasEntryState: 'idle',
          canvasHydrationSessionId: null,
          canvasHydrationError: null,
        });
      }
      console.error('[artboard] startup restore failed', error);
      finishStartupRestorePerf({ status: 'failed', error: getCanvasHydrationErrorMessage(error) });
      return false;
    }
  },
  setViewport: (viewport) => {
    const state = get();
    if (!state.currentBoard) return;
    const nextViewport = {
      scale: clampBoardScale(viewport.scale),
      offsetX: roundBoardValue(viewport.offsetX),
      offsetY: roundBoardValue(viewport.offsetY),
    };
    set({
      currentBoard: { ...state.currentBoard, viewport: nextViewport },
      linkedSession: state.linkedSession
        ? {
            ...state.linkedSession,
            viewport: nextViewport,
          }
        : state.linkedSession,
    });
  },
  panViewport: (deltaX, deltaY) => {
    const state = get();
    if (!state.currentBoard) return;
    get().setViewport({
      ...state.currentBoard.viewport,
      offsetX: state.currentBoard.viewport.offsetX + deltaX,
      offsetY: state.currentBoard.viewport.offsetY + deltaY,
    });
  },
  zoomViewport: (scale, centerX, centerY) => {
    const state = get();
    if (!state.currentBoard) return;
    const previousScale = state.currentBoard.viewport.scale;
    const nextScale = clampBoardScale(scale);
    if (nextScale === previousScale) return;
    const scaleRatio = nextScale / previousScale;
    get().setViewport({
      scale: nextScale,
      offsetX: centerX - (centerX - state.currentBoard.viewport.offsetX) * scaleRatio,
      offsetY: centerY - (centerY - state.currentBoard.viewport.offsetY) * scaleRatio,
    });
  },
  selectItem: (itemId) => {
    const state = get();
    if (!state.currentBoard) return;
    set({
      selectedItemId: itemId,
      currentBoard: {
        ...state.currentBoard,
        lastOpenedItemId: itemId,
      },
    });
  },

  createCanvasFromBoard: async () => {
    const state = get();
    const selectedItem = getSelectedArtboardItem({
      currentBoard: state.currentBoard,
      selectedItemId: state.selectedItemId,
    });
    const lastUsed = useSettingsStore.getState().newFile.lastUsed;
    const width = selectedItem?.documentSize.width ?? lastUsed.width;
    const height = selectedItem?.documentSize.height ?? lastUsed.height;
    const dpi = selectedItem?.documentSize.dpi ?? 72;
    return createCanvasOnBoard(get, set, {
      width,
      height,
      dpi,
      backgroundPreset: lastUsed.backgroundPreset,
    });
  },
  createCanvasFromBoardWithOptions: async (options) => {
    return createCanvasOnBoard(get, set, {
      width: options.width,
      height: options.height,
      dpi: 72,
      backgroundPreset: options.backgroundPreset,
      persistLastUsed: options,
    });
  },
  updateItemTransform: (itemId, transform) => {
    const state = get();
    const board = state.currentBoard;
    if (!board) return;
    const currentItem = board.items.find((item) => item.id === itemId);
    if (!currentItem) return;
    const nextItem: ArtboardItemV1 = {
      ...currentItem,
      transform: {
        ...currentItem.transform,
        ...transform,
        x: transform.x !== undefined ? roundBoardValue(transform.x) : currentItem.transform.x,
        y: transform.y !== undefined ? roundBoardValue(transform.y) : currentItem.transform.y,
        scale:
          transform.scale !== undefined
            ? clampItemScale(transform.scale)
            : currentItem.transform.scale,
      },
    };
    if (
      nextItem.transform.x === currentItem.transform.x &&
      nextItem.transform.y === currentItem.transform.y &&
      nextItem.transform.scale === currentItem.transform.scale
    ) {
      return;
    }
    set({
      currentBoard: {
        ...board,
        items: replaceItem(board.items, nextItem),
      },
    });
  },
  toggleSnap: () => {
    const state = get();
    if (!state.currentBoard) return;
    set({ currentBoard: { ...state.currentBoard, snapEnabled: !state.currentBoard.snapEnabled } });
  },
  toggleGrid: () => {
    const state = get();
    if (!state.currentBoard) return;
    set({ currentBoard: { ...state.currentBoard, gridEnabled: !state.currentBoard.gridEnabled } });
  },
  requestDeleteSelected: () => {
    const state = get();
    const selectedItem = getArtboardDeleteTarget({
      currentBoard: state.currentBoard,
      selectedItemId: state.selectedItemId,
      pendingDeleteItemId: null,
    });
    if (!selectedItem) return;
    set({ pendingDeleteItemId: selectedItem.id });
  },
  cancelDeleteSelected: () => {
    if (!get().pendingDeleteItemId) return;
    set({ pendingDeleteItemId: null });
  },
  deleteSelected: async () => {
    const state = get();
    const selectedItem = getArtboardDeleteTarget({
      currentBoard: state.currentBoard,
      selectedItemId: state.selectedItemId,
      pendingDeleteItemId: state.pendingDeleteItemId,
    });
    if (!selectedItem) return false;
    return await deleteBoardItemById(get, set, selectedItem.id);
  },
  enterSelectedCanvas: async () =>
    await enterSelectedCanvasAction({
      get,
      set,
      selectedItem: getSelectedArtboardItem({
        currentBoard: get().currentBoard,
        selectedItemId: get().selectedItemId,
      }),
      persistCurrentBoardState: async (writeMode, trigger) =>
        await persistCurrentBoardState(get, set, false, writeMode, trigger),
      cancelPendingAutosave: () => clearArtboardAutosaveTimer(),
      schedulePersistRetry: () => scheduleArtboardAutosave({ get, writeMode: 'dirty' }),
    }),
  returnToBoard: async () =>
    await returnToBoardAction({
      get,
      set,
      persistCurrentBoardState: async (writeMode, trigger) =>
        await persistCurrentBoardState(get, set, false, writeMode, trigger),
      schedulePersistRetry: () => scheduleArtboardAutosave({ get, writeMode: 'dirty' }),
    }),
  recordResizeSync: (options, previousWidth, previousHeight) => {
    const state = get();
    if (!state.linkedSession) return;
    set({
      pendingResizeSync: {
        itemId: state.linkedSession.itemId,
        previousWidth,
        previousHeight,
        nextWidth: options.width,
        nextHeight: options.height,
        anchor: options.anchor,
      },
    });
  },
  clearLinkedSession: async () => {
    set({
      linkedSession: null,
      pendingResizeSync: null,
      canvasEntryState: 'ready',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
    });
    await persistRecentBoardReference({
      runtime: getCurrentRuntimeKind(),
      boardPath: null,
      boardId: null,
      linkedSession: null,
    });
  },
}));
