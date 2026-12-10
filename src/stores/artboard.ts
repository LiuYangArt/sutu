import { create } from 'zustand';
import { resolveBackgroundFillColor } from '@/appBridgeShared';
import type { ResizeCanvasOptions } from '@/stores/document';
import {
  useSettingsStore,
  type NewFileBackgroundPreset,
  type NewFileOrientation,
} from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useToastStore } from '@/stores/toast';
import { t } from '@/i18n';
import {
  buildRestoreDeletedItemPatch,
  captureDeletedArtboardItemBackup,
  type DeletedArtboardItemBackup,
} from '@/artboard/undoDeleteItem';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardDesktopSnapshotWriteMode,
  ArtboardItemSyncStatusMap,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardPersistTrigger,
  ArtboardResizeSyncState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
  ArtboardViewportState,
} from '@/artboard/types';
import {
  getCurrentRuntimeKind,
  isSutuBoardPath,
  loadDesktopBoardForWorkspace,
  loadPersistedArtboardSession,
  loadWorkspaceBoard,
  persistRecentBoardReference,
  readWorkspaceWriterRevision,
} from '@/artboard/persistence';
import { createBlankProjectSnapshot } from '@/artboard/projectBridge';
import { resolveStartupArtboardAppMode } from '@/artboard/startup';
import { getCanvasHydrationErrorMessage } from '@/artboard/canvasEntry';
import { createArtboardLinkedSession } from '@/artboard/linkedCanvasSession';
import { startArtboardPerf } from '@/artboard/perf';
import {
  activateCanvasFromRegistry,
  enterSelectedCanvasAction,
} from '@/artboard/navigation/enterCanvas';
import {
  clearItemSyncStatuses,
  markItemUnsynced,
  returnToBoardAction,
} from '@/artboard/navigation/returnToBoard';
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
import { resolveSutuCheckpointReason } from '@/artboard/sutuCheckpointPreference';
import { promptForWorkspaceSavePath } from '@/artboard/workspaceSaveDialog';
import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot } from '@/artboard/content/snapshotCodec';
import {
  assertNoFailedCapture,
  captureOpenCanvas,
  flushBoardForExit,
} from '@/artboard/content/openCanvasCapture';
import { installIdleCapture, persistBoardOnPageHide } from '@/artboard/content/idleCapture';
import {
  BOARD_EDIT_SAVE_DEBOUNCE_MS,
  configureBoardPersistence,
  flushWorkspace,
  markWorkspaceSyncRecordStale,
  requestWorkspaceSave,
} from '@/artboard/persist/boardPersistence';
import { resolveStoredSutuCommitId } from '@/artboard/persist/workspaceTarget';
import { resolveSutuOpen } from '@/artboard/sutuOpenSource';
import { writeSutu } from '@/artboard/persist/sutuTarget';
import {
  activateLoadedBoard,
  activateWorkspaceBoard,
  buildFreshBoardContent,
  prepareBoardSwitch,
  reuseWorkspaceObjectIds,
} from '@/artboard/boardLoading';
import { waitForPendingCapture } from '@/artboard/returnRuntime';
import {
  getResidentCanvasSession,
  invalidateResidentCanvasSession,
} from '@/artboard/residentCanvasSession';
import { normalizeBoardForWorkspace } from '@/workspace/repo/artboardWorkspaceRepo';
import {
  getBoardScreenCenter,
  getNextCanvasName,
  getSelectedArtboardItem,
  shouldPromptForDesktopBoardSave,
} from '@/artboard/storeUtils';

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

/**
 * Canvas content and its dirty state live in the content registry
 * (`@/artboard/content/canvasContentRegistry`); this store holds the board document,
 * previews and UI state.
 */
interface ArtboardState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  /** `.sutu` file of the board (desktop), the target of explicit saves. */
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  sutuSession: ArtboardSutuSessionState | null;
  /**
   * Commit of `currentBoardPath` that the registry's persisted `.sutu` versions describe
   * (stored in the workspace sync record). `null` when unknown or never saved.
   */
  sutuCommitId: string | null;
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
  /**
   * `explicit` also captures the open canvas and writes the `.sutu` file (desktop); other
   * triggers write the workspace. Every trigger writes all changed content, so `writeMode`
   * no longer selects what is written.
   */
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
  restoreDeletedItem: (backup: DeletedArtboardItemBackup) => boolean;
  enterSelectedCanvas: () => Promise<boolean>;
  returnToBoard: () => Promise<boolean>;
  /** App exit: capture the open canvas and write the workspace; throws on failure. */
  flushBoardForExit: () => Promise<void>;
  /** Web page hide or close: write the workspace, capturing the open canvas if idle. */
  persistBoardOnPageHide: () => Promise<void>;
  recordResizeSync: (
    options: ResizeCanvasOptions,
    previousWidth: number,
    previousHeight: number
  ) => void;
  clearLinkedSession: () => Promise<void>;
}

type StoreGet = () => ArtboardState;
type StoreSet = (partial: Partial<ArtboardState>) => void;

function omitRecordKeys<T>(record: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  const next = { ...record };
  for (const key of keys) delete next[key];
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

function workspaceSutuPath(state: Pick<ArtboardState, 'currentBoardPath'>): string | null {
  return getCurrentRuntimeKind() === 'tauri' ? state.currentBoardPath : null;
}

/** Apply a change to the board document and schedule the workspace write. */
function commitBoardEdit(
  set: StoreSet,
  patch: Partial<ArtboardState>,
  debounceMs = BOARD_EDIT_SAVE_DEBOUNCE_MS
): void {
  set(patch);
  const boardId = patch.currentBoard?.boardId;
  if (!boardId || canvasContentRegistry.getBoardId() !== boardId) {
    throw new Error(`[artboard] Board edit for ${boardId ?? 'no board'} is not the loaded board`);
  }
  canvasContentRegistry.bumpBoardMeta();
  requestWorkspaceSave(debounceMs);
}

/** Store patch and registry content for a board loaded from outside the workspace. */
function installRuntimeBoard(
  set: StoreSet,
  args: {
    runtimeBoard: ArtboardRuntimeBoardState;
    persisted: { workspace: number; sutu: number };
    writerRevision: number;
    patch?: Partial<ArtboardState>;
  }
): void {
  activateLoadedBoard({
    content: buildFreshBoardContent({
      boardId: args.runtimeBoard.board.boardId,
      managedSnapshots: args.runtimeBoard.managedSnapshots,
      persisted: args.persisted,
    }),
    writerRevision: args.writerRevision,
  });
  set({
    ...buildMaterializedRuntimeBoardPatch(args.runtimeBoard),
    linkedSession: null,
    ...args.patch,
  });
}

/**
 * First steps of every load (plan §5.9): capture the open canvas, finish captures and write
 * the current board to the workspace. A canvas whose read-back failed has strokes only on
 * the GPU, so the load fails instead of discarding them.
 */
async function prepareLoad(get: StoreGet, set: StoreSet): Promise<void> {
  await captureOpenCanvas({ get, set });
  await waitForPendingCapture();
  assertNoFailedCapture(get());
  await prepareBoardSwitch();
}

/**
 * Open a `.sutu` file as the current board. The open rules (`sutuOpenSource.ts`) pick the
 * file or the workspace copy; with the file, the workspace save then stores it.
 */
async function openSutuBoard(
  get: StoreGet,
  set: StoreSet,
  path: string
): Promise<ArtboardRuntimeBoardState> {
  const loaded = await loadDesktopBoardForWorkspace(path);
  await prepareLoad(get, set);
  const board = normalizeBoardForWorkspace(loaded.runtimeBoard.board);
  const resolved = await resolveSutuOpen({
    boardId: board.boardId,
    path,
    fileCommitId: loaded.commitId,
  });
  if (resolved.source === 'workspace') {
    set(
      activateWorkspaceBoard({
        loaded: resolved.workspace,
        sutuPath: path,
        sutuCommitId: loaded.commitId,
      })
    );
    return resolved.workspace.runtimeBoard;
  }
  const runtimeBoard = { ...loaded.runtimeBoard, board };
  installRuntimeBoard(set, {
    runtimeBoard,
    // The file holds this content; the workspace does not yet.
    persisted: { workspace: 0, sutu: 1 },
    writerRevision: resolved.writerRevision,
    patch: {
      currentBoardPath: path,
      isBoardTempPath: false,
      sutuSession: null,
      sutuCommitId: loaded.commitId,
    },
  });
  requestWorkspaceSave();
  return runtimeBoard;
}

/** Load a board from the workspace (startup restore). */
async function loadBoardFromWorkspace(
  get: StoreGet,
  set: StoreSet,
  boardId: string,
  sutuPath: string | null
): Promise<ArtboardRuntimeBoardState> {
  await prepareLoad(get, set);
  const loaded = await loadWorkspaceBoard(boardId);
  set(
    activateWorkspaceBoard({
      loaded,
      sutuPath,
      sutuCommitId: resolveStoredSutuCommitId(loaded.sync, sutuPath),
    })
  );
  return loaded.runtimeBoard;
}

async function createCanvasOnBoard(
  get: StoreGet,
  set: StoreSet,
  args: {
    width: number;
    height: number;
    dpi: number;
    backgroundPreset: NewFileBackgroundPreset;
    persistLastUsed?: ArtboardCreateCanvasOptions;
  }
): Promise<boolean> {
  const board = get().currentBoard;
  if (!board) return false;

  const currentToolBackground = useToolStore.getState().backgroundColor;
  const fillColor = resolveBackgroundFillColor(args.backgroundPreset, currentToolBackground);
  const snapshot = await createBlankProjectSnapshot({
    width: args.width,
    height: args.height,
    dpi: args.dpi,
    fillColor,
  });
  const state = get();
  const liveBoard = state.currentBoard;
  if (!liveBoard || liveBoard.boardId !== board.boardId) return false;
  const center = getBoardScreenCenter({
    workspaceSize: state.workspaceSize,
    currentBoard: liveBoard,
  });
  const item = createManagedItem({
    name: getNextCanvasName(liveBoard),
    width: args.width,
    height: args.height,
    dpi: args.dpi,
    x: roundBoardValue(center.x - args.width * 0.5),
    y: roundBoardValue(center.y - args.height * 0.5),
    runtime: 'web-managed',
    webObjectId: createId('canvasObject'),
  });

  canvasContentRegistry.commitSnapshot(item.id, normalizeSnapshot(snapshot, 'stored'));
  commitBoardEdit(set, {
    currentBoard: {
      ...liveBoard,
      items: [...liveBoard.items, item],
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
  });

  if (args.persistLastUsed) {
    useSettingsStore.getState().setNewFileLastUsed(args.persistLastUsed);
  }
  return true;
}

/** Write the board to its `.sutu` file (desktop explicit save). Returns false on cancel. */
async function saveToSutuFile(get: StoreGet, set: StoreSet, saveAs: boolean): Promise<boolean> {
  const state = get();
  const board = state.currentBoard;
  if (!board) return false;
  let targetPath = state.currentBoardPath;
  const shouldPrompt = shouldPromptForDesktopBoardSave({
    saveAs,
    targetPath,
    isBoardTempPath: false,
    trigger: 'explicit',
  });
  if (shouldPrompt) targetPath = await promptForWorkspaceSavePath(targetPath);
  if (!targetPath) return false;

  const latest = get();
  if (!latest.currentBoard || latest.currentBoard.boardId !== board.boardId) {
    throw new Error('[artboard] Board changed while choosing the .sutu save path');
  }
  const settings = useSettingsStore.getState().general;
  const result = await writeSutu({
    registry: canvasContentRegistry,
    board: latest.currentBoard,
    previewUrls: latest.previewUrls,
    sutuSession: latest.sutuSession,
    targetPath,
    // A new target file gets everything; the current one only what changed since.
    writeMode: shouldPrompt || targetPath !== state.currentBoardPath ? 'all' : 'dirty',
    checkpointReason: resolveSutuCheckpointReason({
      isSutuTarget: isSutuBoardPath(targetPath),
      enableSutuInternalCheckpoints: settings.enableSutuInternalCheckpoints,
      trigger: 'explicit',
    }),
    keepCheckpointCount: settings.desktopWorkspaceCheckpointLimit,
  });
  if (get().currentBoard?.boardId !== board.boardId) return true;

  set({
    currentBoardPath: targetPath,
    isBoardTempPath: false,
    sutuSession: result.sutuSession,
    sutuCommitId: result.commitId,
  });
  markWorkspaceSyncRecordStale();
  await persistRecentBoardReference({
    runtime: 'tauri',
    boardPath: targetPath,
    boardId: board.boardId,
    linkedSession: get().linkedSession,
  });
  return true;
}

async function saveCurrentBoardNow(
  get: StoreGet,
  set: StoreSet,
  saveAs: boolean,
  trigger: ArtboardSaveTrigger
): Promise<boolean> {
  if (!get().currentBoard) return false;
  const runtime = getCurrentRuntimeKind();
  const finishPersistPerf = startArtboardPerf('persist board total', { runtime, trigger });
  const explicit = trigger === 'explicit';
  if (explicit) set({ isSaving: true });
  try {
    if (explicit) await captureOpenCanvas({ get, set });
    // A return capture still running holds the newest content of its canvas.
    await waitForPendingCapture();
    await flushWorkspace();
    assertNoFailedCapture(get());
    if (explicit && runtime === 'tauri' && !(await saveToSutuFile(get, set, saveAs))) {
      finishPersistPerf({ status: 'cancelled', reason: 'missing-target-path' });
      return false;
    }
    finishPersistPerf({ status: 'success' });
    return true;
  } catch (error) {
    console.error('[artboard] save failed', error);
    finishPersistPerf({
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    if (explicit) set({ isSaving: false });
  }
}

function deleteBoardItemById(get: StoreGet, set: StoreSet, itemId: string): boolean {
  const state = get();
  const board = state.currentBoard;
  const item = board?.items.find((candidate) => candidate.id === itemId) ?? null;
  if (!board || !item) {
    if (state.pendingDeleteItemId === itemId) set({ pendingDeleteItemId: null });
    return false;
  }
  const nextItems = board.items.filter((candidate) => candidate.id !== item.id);
  const nextSelectedItemId = nextItems[nextItems.length - 1]?.id ?? null;
  // Board record and object deletion are written in one workspace transaction.
  canvasContentRegistry.removeItem(
    item.id,
    item.source.ownership === 'managed' ? (item.source.webObjectId ?? null) : null
  );
  const resident = getResidentCanvasSession();
  if (resident?.boardId === board.boardId && resident.itemId === item.id) {
    invalidateResidentCanvasSession();
  }
  commitBoardEdit(
    set,
    {
      currentBoard: { ...board, items: nextItems, lastOpenedItemId: nextSelectedItemId },
      selectedItemId: nextSelectedItemId,
      previewUrls: omitRecordKeys(state.previewUrls, [item.id]),
      displayPreviewCanvases: omitRecordKeys(state.displayPreviewCanvases, [item.id]),
      itemSyncStatuses: omitRecordKeys(state.itemSyncStatuses, [item.id]),
      pendingDeleteItemId: null,
    },
    0
  );
  return true;
}

function updateBoard(
  get: StoreGet,
  set: StoreSet,
  update: (board: ArtboardDocumentV1, state: ArtboardState) => Partial<ArtboardState> | null
): void {
  const state = get();
  if (!state.currentBoard) return;
  const patch = update(state.currentBoard, state);
  if (patch) commitBoardEdit(set, patch);
}

function restoreLinkedCanvas(
  get: StoreGet,
  set: StoreSet,
  runtimeBoard: ArtboardRuntimeBoardState,
  linked: NonNullable<ReturnType<typeof loadPersistedArtboardSession>['linkedSession']>,
  runtime: 'web' | 'tauri'
): boolean {
  const item = runtimeBoard.board.items.find((candidate) => candidate.id === linked.itemId);
  if (!item) return false;
  activateCanvasFromRegistry({
    get,
    set,
    item,
    linkedSession: createArtboardLinkedSession({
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
    }),
  });
  return true;
}

const initialPersistedArtboardSession = loadPersistedArtboardSession();

export const useArtboardStore = create<ArtboardState>((set, get) => {
  configureBoardPersistence({
    readContext: () => {
      const state = get();
      const sutuPath = workspaceSutuPath(state);
      return {
        board: state.currentBoard,
        sutuPath,
        sutuCommitId: sutuPath === null ? null : state.sutuCommitId,
      };
    },
    onWorkspaceSynced: (syncedItemIds) => {
      const statuses = get().itemSyncStatuses;
      const next = clearItemSyncStatuses(statuses, syncedItemIds, 'workspace');
      if (next !== statuses) set({ itemSyncStatuses: next });
    },
    onWorkspaceFailed: (unsyncedItemIds, error) => {
      set({
        itemSyncStatuses: markItemUnsynced(
          get().itemSyncStatuses,
          unsyncedItemIds,
          error,
          'workspace'
        ),
      });
    },
  });

  return {
    appMode: resolveStartupArtboardAppMode(initialPersistedArtboardSession),
    currentBoard: null,
    currentBoardPath: null,
    isBoardTempPath: false,
    selectedItemId: null,
    previewUrls: {},
    displayPreviewCanvases: {},
    sutuSession: null,
    sutuCommitId: null,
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
      await prepareLoad(get, set);
      const board = createEmptyBoard('web-managed');
      installRuntimeBoard(set, {
        runtimeBoard: {
          board,
          boardPath: null,
          isBoardTempPath: false,
          previews: {},
          managedSnapshots: {},
          sutuSession: null,
        },
        persisted: { workspace: 0, sutu: 0 },
        writerRevision: 0,
        patch: { selectedItemId: null },
      });
      requestWorkspaceSave();
      await persistRecentBoardReference({
        runtime: getCurrentRuntimeKind(),
        boardPath: null,
        boardId: board.boardId,
        linkedSession: null,
      });
      return true;
    },
    saveCurrentBoard: async (saveAs = false, _writeMode = 'all', trigger = 'internal') =>
      await saveCurrentBoardNow(get, set, saveAs, trigger),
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
      const boardPath = state.currentBoardPath;
      if (getCurrentRuntimeKind() !== 'tauri' || !boardPath || !isSutuBoardPath(boardPath)) {
        return false;
      }

      set({ isLoading: true });
      try {
        const runtimeBoard = await loadSutuCheckpointRuntime({
          boardPath,
          checkpointId,
          session: state.sutuSession,
          isBoardTempPath: state.isBoardTempPath,
        });
        if (!runtimeBoard) {
          set({ isLoading: false });
          return false;
        }
        await prepareLoad(get, set);
        const board = normalizeBoardForWorkspace(
          reuseWorkspaceObjectIds(runtimeBoard.board, get().currentBoard)
        );
        installRuntimeBoard(set, {
          runtimeBoard: { ...runtimeBoard, board },
          // Neither the workspace nor the file head holds the checkpoint content.
          persisted: { workspace: 0, sutu: 0 },
          writerRevision: await readWorkspaceWriterRevision(board.boardId),
          // The file head is unchanged; its content is just no longer the board's.
          patch: {
            currentBoardPath: boardPath,
            sutuSession: state.sutuSession,
            sutuCommitId: state.sutuCommitId,
          },
        });
        await flushWorkspace();
        set({ isLoading: false });
        return true;
      } catch (error) {
        console.error('[artboard] restore sutu checkpoint failed', error);
        set({ isLoading: false });
        return false;
      }
    },
    openBoardFromPath: async (path) => {
      set({ isLoading: true });
      try {
        const runtimeBoard = await openSutuBoard(get, set, path);
        await persistRecentBoardReference({
          runtime: 'tauri',
          boardPath: path,
          boardId: runtimeBoard.board.boardId,
          linkedSession: null,
        });
        set({ isLoading: false });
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
        const linked = session.linkedSession;
        if (linked?.boardId) {
          const runtimeBoard = await loadBoardFromWorkspace(
            get,
            set,
            linked.boardId,
            runtime === 'tauri' ? linked.boardPath : null
          );
          const restored = restoreLinkedCanvas(get, set, runtimeBoard, linked, runtime);
          finishStartupRestorePerf({
            status: 'success',
            mode: restored ? 'linked-canvas' : 'artboard-fallback',
          });
          return true;
        }

        const recentBoardId = session.recentBoardId ?? session.recentWebBoardId;
        if (recentBoardId) {
          await loadBoardFromWorkspace(
            get,
            set,
            recentBoardId,
            runtime === 'tauri' ? session.recentDesktopBoardPath : null
          );
          finishStartupRestorePerf({ status: 'success', mode: 'recent-board' });
          return true;
        }

        if (runtime === 'tauri' && session.recentDesktopBoardPath) {
          const runtimeBoard = await openSutuBoard(get, set, session.recentDesktopBoardPath);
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
        finishStartupRestorePerf({
          status: 'failed',
          error: getCanvasHydrationErrorMessage(error),
        });
        return false;
      }
    },
    setViewport: (viewport) => {
      updateBoard(get, set, (board, state) => {
        const nextViewport = {
          scale: clampBoardScale(viewport.scale),
          offsetX: roundBoardValue(viewport.offsetX),
          offsetY: roundBoardValue(viewport.offsetY),
        };
        return {
          currentBoard: { ...board, viewport: nextViewport },
          linkedSession: state.linkedSession
            ? { ...state.linkedSession, viewport: nextViewport }
            : state.linkedSession,
        };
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
      updateBoard(get, set, (board) => ({
        selectedItemId: itemId,
        currentBoard: { ...board, lastOpenedItemId: itemId },
      }));
    },
    createCanvasFromBoard: async () => {
      const state = get();
      const selectedItem = getSelectedArtboardItem({
        currentBoard: state.currentBoard,
        selectedItemId: state.selectedItemId,
      });
      const lastUsed = useSettingsStore.getState().newFile.lastUsed;
      return await createCanvasOnBoard(get, set, {
        width: selectedItem?.documentSize.width ?? lastUsed.width,
        height: selectedItem?.documentSize.height ?? lastUsed.height,
        dpi: selectedItem?.documentSize.dpi ?? 72,
        backgroundPreset: lastUsed.backgroundPreset,
      });
    },
    createCanvasFromBoardWithOptions: async (options) =>
      await createCanvasOnBoard(get, set, {
        width: options.width,
        height: options.height,
        dpi: 72,
        backgroundPreset: options.backgroundPreset,
        persistLastUsed: options,
      }),
    updateItemTransform: (itemId, transform) => {
      updateBoard(get, set, (board) => {
        const currentItem = board.items.find((item) => item.id === itemId);
        if (!currentItem) return null;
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
          return null;
        }
        return { currentBoard: { ...board, items: replaceItem(board.items, nextItem) } };
      });
    },
    toggleSnap: () => {
      updateBoard(get, set, (board) => ({
        currentBoard: { ...board, snapEnabled: !board.snapEnabled },
      }));
    },
    toggleGrid: () => {
      updateBoard(get, set, (board) => ({
        currentBoard: { ...board, gridEnabled: !board.gridEnabled },
      }));
    },
    requestDeleteSelected: () => {
      void get().deleteSelected();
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
      if (!selectedItem || !state.currentBoard) return false;
      const backup = await captureDeletedArtboardItemBackup({
        boardId: state.currentBoard.boardId,
        items: state.currentBoard.items,
        item: selectedItem,
        previewUrl: state.previewUrls[selectedItem.id],
        displayPreviewCanvas: state.displayPreviewCanvases[selectedItem.id],
      });
      const deleted = deleteBoardItemById(get, set, selectedItem.id);
      if (deleted) {
        useToastStore
          .getState()
          .pushToast(t('artboard.toast.deleted', { name: backup.item.name }), {
            variant: 'info',
            action: {
              label: t('common.undo'),
              onClick: () => {
                get().restoreDeletedItem(backup);
              },
            },
          });
      }
      return deleted;
    },
    restoreDeletedItem: (backup) => {
      const state = get();
      const patch = buildRestoreDeletedItemPatch({
        board: state.currentBoard,
        previewUrls: state.previewUrls,
        displayPreviewCanvases: state.displayPreviewCanvases,
        backup,
      });
      if (!patch) return false;
      commitBoardEdit(set, patch, 0);
      return true;
    },
    enterSelectedCanvas: async () =>
      await enterSelectedCanvasAction({
        get,
        set,
        selectedItem: getSelectedArtboardItem({
          currentBoard: get().currentBoard,
          selectedItemId: get().selectedItemId,
        }),
      }),
    returnToBoard: async () => returnToBoardAction({ get, set }),
    flushBoardForExit: async () => await flushBoardForExit({ get, set }),
    persistBoardOnPageHide: async () => await persistBoardOnPageHide({ get, set }),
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
  };
});

installIdleCapture(useArtboardStore);
