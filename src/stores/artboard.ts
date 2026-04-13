import { create } from 'zustand';
import { save, writeTextFile } from '@/platform/adapter';
import { resolveBackgroundFillColor } from '@/appBridgeShared';
import { useDocumentStore, type ResizeCanvasOptions } from '@/stores/document';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardDesktopSnapshotWriteMode,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
  ArtboardRuntimeBoardState,
  ArtboardViewportState,
} from '@/artboard/types';
import {
  createTemporaryDesktopBoardPath,
  deleteWebManagedObject,
  getCurrentRuntimeKind,
  loadDesktopBoardRuntime,
  loadPersistedArtboardSession,
  loadWebBoardRuntime,
  persistRecentBoardReference,
  saveDesktopBoardRuntime,
  saveWebBoardRuntime,
} from '@/artboard/persistence';
import {
  buildCurrentProjectSnapshot,
  cloneProjectSnapshot,
  createBlankProjectSnapshot,
  getSnapshotDimensions,
  loadProjectSnapshotFromDesktopPath,
  saveProjectSnapshotToTarget,
} from '@/artboard/projectBridge';
import { resolveStartupArtboardAppMode } from '@/artboard/startup';
import { getCanvasHydrationErrorMessage } from '@/artboard/canvasEntry';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
} from '@/artboard/linkedCanvasSession';
import { startArtboardPerf } from '@/artboard/perf';
import {
  clampBoardScale,
  clampItemScale,
  createEmptyBoard,
  createId,
  createManagedItem,
  replaceItem,
  resolvePreviewDataUrl,
  roundBoardValue,
  syncTransformForResize,
} from '@/artboard/utils';
const AUTOSAVE_DELAY_MS = 400;
const DEFAULT_BOARD_FILE_NAME = 'untitled-artboard.sutuboard';
const BOARD_FILE_FILTERS = [{ name: 'Sutu Artboard', extensions: ['sutuboard'] }];
let autosaveTimer: number | null = null;
let pendingAutosaveWriteMode: ArtboardDesktopSnapshotWriteMode = 'none';
interface WorkspaceSize {
  width: number;
  height: number;
}
interface ArtboardState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  selectedItemId: string | null;
  previewUrls: Record<string, string>;
  managedSnapshots: Record<string, ReturnType<typeof cloneProjectSnapshot>>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  workspaceSize: WorkspaceSize;
  isLoading: boolean;
  isSaving: boolean;
  setAppMode: (mode: AppMode) => void;
  setWorkspaceSize: (size: WorkspaceSize) => void;
  createNewArtboard: () => Promise<boolean>;
  saveCurrentBoard: (
    saveAs?: boolean,
    writeMode?: ArtboardDesktopSnapshotWriteMode
  ) => Promise<boolean>;
  openBoardFromPath: (path: string) => Promise<boolean>;
  openBoardFromFilePayload: (fileName: string, rawText: string) => Promise<boolean>;
  restoreOnStartup: () => Promise<boolean>;
  setViewport: (viewport: ArtboardViewportState) => void;
  panViewport: (deltaX: number, deltaY: number) => void;
  zoomViewport: (scale: number, centerX: number, centerY: number) => void;
  selectItem: (itemId: string | null) => void;
  createCanvasFromBoard: () => Promise<boolean>;
  updateItemTransform: (itemId: string, transform: Partial<ArtboardItemV1['transform']>) => void;
  toggleSnap: () => void;
  toggleGrid: () => void;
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
function clearAutosaveTimer(resetWriteMode = true): void {
  if (autosaveTimer !== null) {
    window.clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }
  if (resetWriteMode) {
    pendingAutosaveWriteMode = 'none';
  }
}
function getBoardScreenCenter(state: ArtboardState): { x: number; y: number } {
  const width = Math.max(1, state.workspaceSize.width || 1280);
  const height = Math.max(1, state.workspaceSize.height || 720);
  const board = state.currentBoard;
  const viewport = board?.viewport ?? { scale: 1, offsetX: 0, offsetY: 0 };
  return {
    x: (width * 0.5 - viewport.offsetX) / viewport.scale,
    y: (height * 0.5 - viewport.offsetY) / viewport.scale,
  };
}
function scheduleAutosave(
  get: () => ArtboardState,
  writeMode: ArtboardDesktopSnapshotWriteMode
): void {
  const nextWriteMode = pendingAutosaveWriteMode === 'all' || writeMode === 'all' ? 'all' : 'none';
  clearAutosaveTimer(false);
  pendingAutosaveWriteMode = nextWriteMode;
  autosaveTimer = window.setTimeout(() => {
    const autosaveWriteMode = pendingAutosaveWriteMode;
    pendingAutosaveWriteMode = 'none';
    void get().saveCurrentBoard(false, autosaveWriteMode);
  }, AUTOSAVE_DELAY_MS);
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
function getSelectedItem(state: ArtboardState): ArtboardItemV1 | null {
  if (!state.currentBoard || !state.selectedItemId) return null;
  return state.currentBoard.items.find((item) => item.id === state.selectedItemId) ?? null;
}
function getNextCanvasName(board: ArtboardDocumentV1 | null): string {
  const count = board?.items.length ?? 0;
  return `Canvas ${count + 1}`;
}
function materializeRuntimeBoard(
  set: (partial: Partial<ArtboardState>) => void,
  runtimeBoard: ArtboardRuntimeBoardState
): void {
  set({
    currentBoard: runtimeBoard.board,
    currentBoardPath: runtimeBoard.boardPath,
    isBoardTempPath: runtimeBoard.isBoardTempPath,
    selectedItemId: runtimeBoard.board.lastOpenedItemId,
    previewUrls: Object.fromEntries(
      Object.entries(runtimeBoard.previews).map(([itemId, entry]) => [itemId, entry.dataUrl])
    ),
    managedSnapshots: Object.fromEntries(
      Object.entries(runtimeBoard.managedSnapshots).map(([itemId, snapshot]) => [
        itemId,
        cloneProjectSnapshot(snapshot),
      ])
    ),
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
    appMode: 'artboard-browse',
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
  });
}
async function persistCurrentBoardState(
  get: () => ArtboardState,
  set: (partial: Partial<ArtboardState>) => void,
  saveAs: boolean,
  writeMode: ArtboardDesktopSnapshotWriteMode = 'all'
): Promise<boolean> {
  const state = get();
  if (!state.currentBoard) return false;
  const runtime = getCurrentRuntimeKind();
  set({ isSaving: true });
  try {
    if (runtime === 'tauri') {
      let targetPath = state.currentBoardPath;
      const previousTargetPath = state.currentBoardPath;
      const shouldPrompt = saveAs || !targetPath || state.isBoardTempPath;
      if (shouldPrompt) {
        targetPath = await save({
          title: 'Save Artboard',
          filters: BOARD_FILE_FILTERS,
          defaultPath: targetPath ?? DEFAULT_BOARD_FILE_NAME,
        });
      }
      if (!targetPath) {
        set({ isSaving: false });
        return false;
      }
      const shouldWriteAllManaged =
        writeMode === 'all' &&
        (!!saveAs || !previousTargetPath || previousTargetPath !== targetPath);
      const previewWriteMode = shouldWriteAllManaged
        ? 'all'
        : writeMode === 'all'
          ? 'dirty'
          : 'none';
      const managedSnapshotWriteMode = shouldWriteAllManaged
        ? 'all'
        : writeMode === 'all'
          ? 'dirty'
          : 'none';
      const dirtyManagedIds = Object.keys(state.dirtyManagedItemIds);
      const dirtyPreviewIds = Object.keys(state.dirtyPreviewItemIds);
      const runtimeBoard = await saveDesktopBoardRuntime(
        {
          board: state.currentBoard,
          boardPath: state.currentBoardPath,
          isBoardTempPath: state.isBoardTempPath,
          previews: Object.fromEntries(
            Object.entries(state.previewUrls).map(([itemId, dataUrl]) => [
              itemId,
              { itemId, dataUrl },
            ])
          ),
          managedSnapshots: state.managedSnapshots,
        },
        targetPath,
        false,
        {
          managedSnapshotWriteMode,
          previewWriteMode,
          dirtyItemIds: dirtyManagedIds,
          dirtyPreviewItemIds: dirtyPreviewIds,
        }
      );
      materializeRuntimeBoard(set, runtimeBoard);
      await persistRecentBoardReference({
        runtime,
        boardPath: runtimeBoard.boardPath,
        boardId: runtimeBoard.board.boardId,
        linkedSession: get().linkedSession,
      });
      set({
        isSaving: false,
        dirtyManagedItemIds:
          shouldWriteAllManaged || managedSnapshotWriteMode === 'all'
            ? {}
            : managedSnapshotWriteMode === 'dirty'
              ? omitDirtyRecord(state.dirtyManagedItemIds, dirtyManagedIds)
              : state.dirtyManagedItemIds,
        dirtyPreviewItemIds:
          shouldWriteAllManaged || previewWriteMode === 'all'
            ? {}
            : previewWriteMode === 'dirty'
              ? omitDirtyRecord(state.dirtyPreviewItemIds, dirtyPreviewIds)
              : state.dirtyPreviewItemIds,
      });
      return true;
    }
    const runtimeBoard = await saveWebBoardRuntime({
      board: state.currentBoard,
      boardPath: null,
      isBoardTempPath: false,
      previews: Object.fromEntries(
        Object.entries(state.previewUrls).map(([itemId, dataUrl]) => [itemId, { itemId, dataUrl }])
      ),
      managedSnapshots: state.managedSnapshots,
    });
    materializeRuntimeBoard(set, runtimeBoard);
    await persistRecentBoardReference({
      runtime,
      boardPath: null,
      boardId: runtimeBoard.board.boardId,
      linkedSession: get().linkedSession,
    });
    if (saveAs) {
      const exportPath = await save({
        title: 'Export Artboard',
        filters: BOARD_FILE_FILTERS,
        defaultPath: DEFAULT_BOARD_FILE_NAME,
      });
      if (exportPath) {
        await writeTextFile(exportPath, JSON.stringify({ board: runtimeBoard.board }, null, 2), {
          create: true,
        });
      }
    }
    set({ isSaving: false });
    return true;
  } catch (error) {
    console.error('[artboard] save failed', error);
    set({ isSaving: false });
    return false;
  }
}
const initialPersistedArtboardSession = loadPersistedArtboardSession();
export const useArtboardStore = create<ArtboardState>((set, get) => ({
  appMode: resolveStartupArtboardAppMode(initialPersistedArtboardSession),
  currentBoard: null,
  currentBoardPath: null,
  isBoardTempPath: false,
  selectedItemId: null,
  previewUrls: {},
  managedSnapshots: {},
  dirtyManagedItemIds: {},
  dirtyPreviewItemIds: {},
  linkedSession: null,
  pendingResizeSync: null,
  canvasEntryState: 'ready',
  canvasHydrationSessionId: null,
  canvasHydrationError: null,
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
    clearAutosaveTimer();
    const runtime = getCurrentRuntimeKind();
    const board = createEmptyBoard(runtime === 'tauri' ? 'desktop-file' : 'web-managed');
    let boardPath: string | null = null;
    let isBoardTempPath = false;
    if (runtime === 'tauri') {
      boardPath = await createTemporaryDesktopBoardPath(board.boardId);
      isBoardTempPath = true;
    }
    set({
      appMode: 'artboard-browse',
      currentBoard: board,
      currentBoardPath: boardPath,
      isBoardTempPath,
      selectedItemId: null,
      previewUrls: {},
      managedSnapshots: {},
      dirtyManagedItemIds: {},
      dirtyPreviewItemIds: {},
      linkedSession: null,
      pendingResizeSync: null,
      canvasEntryState: 'idle',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
    });
    const saved = await persistCurrentBoardState(get, set, false, 'none');
    if (!saved) {
      scheduleAutosave(get, 'none');
    }
    return true;
  },
  saveCurrentBoard: async (saveAs = false, writeMode = 'all') => {
    clearAutosaveTimer();
    return await persistCurrentBoardState(get, set, saveAs, writeMode);
  },
  openBoardFromPath: async (path) => {
    set({ isLoading: true });
    try {
      const runtimeBoard = await loadDesktopBoardRuntime(path);
      materializeRuntimeBoard(set, runtimeBoard);
      await persistRecentBoardReference({
        runtime: 'tauri',
        boardPath: runtimeBoard.boardPath,
        boardId: runtimeBoard.board.boardId,
        linkedSession: null,
      });
      set({ isLoading: false, linkedSession: null });
      return true;
    } catch (error) {
      console.error('[artboard] open desktop board failed', error);
      set({ isLoading: false });
      return false;
    }
  },
  openBoardFromFilePayload: async (fileName, rawText) => {
    set({ isLoading: true });
    try {
      const parsed = JSON.parse(rawText) as { board?: ArtboardDocumentV1 };
      const board = parsed.board ?? createEmptyBoard('web-managed');
      const previewUrls = Object.fromEntries(
        board.items.map((item) => [
          item.id,
          resolvePreviewDataUrl({
            fallbackTitle: item.name,
            width: item.documentSize.width,
            height: item.documentSize.height,
          }),
        ])
      );
      set({
        appMode: 'artboard-browse',
        currentBoard: { ...board, title: board.title || fileName },
        currentBoardPath: null,
        isBoardTempPath: false,
        selectedItemId: board.lastOpenedItemId,
        previewUrls,
        managedSnapshots: {},
        dirtyManagedItemIds: {},
        dirtyPreviewItemIds: {},
        linkedSession: null,
        pendingResizeSync: null,
        canvasEntryState: 'idle',
        canvasHydrationSessionId: null,
        canvasHydrationError: null,
        isLoading: false,
      });
      return true;
    } catch (error) {
      console.error('[artboard] open board payload failed', error);
      set({ isLoading: false });
      return false;
    }
  },
  restoreOnStartup: async () => {
    const runtime = getCurrentRuntimeKind();
    const session = loadPersistedArtboardSession();
    const finishStartupRestorePerf = startArtboardPerf('startup restore total', { runtime });
    try {
      if (runtime === 'tauri' && session.linkedSession?.boardPath) {
        const runtimeBoard = await loadDesktopBoardRuntime(session.linkedSession.boardPath);
        materializeRuntimeBoard(set, runtimeBoard);
        const linked = session.linkedSession;
        const item = runtimeBoard.board.items.find((candidate) => candidate.id === linked.itemId);
        const linkedSourcePath = linked.sourcePath;
        if (linkedSourcePath && item) {
          const linkedSession = createArtboardLinkedSession({
            boardId: linked.boardId,
            boardPath: linked.boardPath,
            itemId: linked.itemId,
            viewport: linked.viewport,
            selectedItemId: linked.selectedItemId,
            storageKind: linked.storageKind,
            sourcePath: linkedSourcePath,
            sourceWebObjectId: linked.sourceWebObjectId,
            sourceFormat: linked.sourceFormat,
            isBoardTempPath: linked.isBoardTempPath,
          });
          activateLinkedCanvasEntry({
            get,
            set,
            item,
            linkedSession,
            sourcePath: linkedSourcePath,
            resolveProjectData: async () => {
              const cachedSnapshot = get().managedSnapshots[item.id];
              if (cachedSnapshot) {
                return {
                  projectData: cloneProjectSnapshot(cachedSnapshot),
                  projectFilePath: linkedSourcePath,
                  sourceKind: 'memory',
                };
              }
              const projectData = await loadProjectSnapshotFromDesktopPath(linkedSourcePath);
              return {
                projectData,
                projectFilePath: linkedSourcePath,
                sourceKind: 'disk',
              };
            },
          });
          finishStartupRestorePerf({ status: 'success', mode: 'linked-canvas' });
          return true;
        }
        finishStartupRestorePerf({ status: 'success', mode: 'artboard-fallback' });
        return true;
      }
      if (runtime === 'web' && session.linkedSession?.boardId) {
        const runtimeBoard = await loadWebBoardRuntime(session.linkedSession.boardId);
        materializeRuntimeBoard(set, runtimeBoard);
        const linked = session.linkedSession;
        const item = runtimeBoard.board.items.find((candidate) => candidate.id === linked.itemId);
        if (item) {
          const linkedSession = createArtboardLinkedSession({
            boardId: linked.boardId,
            boardPath: linked.boardPath,
            itemId: linked.itemId,
            viewport: linked.viewport,
            selectedItemId: linked.selectedItemId,
            storageKind: linked.storageKind,
            sourcePath: linked.sourcePath,
            sourceWebObjectId: linked.sourceWebObjectId,
            sourceFormat: linked.sourceFormat,
            isBoardTempPath: linked.isBoardTempPath,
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
              };
            },
          });
          finishStartupRestorePerf({ status: 'success', mode: 'linked-canvas' });
          return true;
        }
        finishStartupRestorePerf({ status: 'success', mode: 'artboard-fallback' });
        return true;
      }
      if (runtime === 'tauri' && session.recentDesktopBoardPath) {
        const restored = await get().openBoardFromPath(session.recentDesktopBoardPath);
        finishStartupRestorePerf({ status: restored ? 'success' : 'miss', mode: 'recent-board' });
        return restored;
      }
      if (runtime === 'web' && session.recentWebBoardId) {
        const runtimeBoard = await loadWebBoardRuntime(session.recentWebBoardId);
        materializeRuntimeBoard(set, runtimeBoard);
        finishStartupRestorePerf({ status: 'success', mode: 'recent-board' });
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
    set({ currentBoard: { ...state.currentBoard, viewport: nextViewport } });
    scheduleAutosave(get, 'none');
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
    const board = state.currentBoard;
    if (!board) return false;
    const selectedItem = getSelectedItem(state);
    const lastUsed = useSettingsStore.getState().newFile.lastUsed;
    const width = selectedItem?.documentSize.width ?? lastUsed.width;
    const height = selectedItem?.documentSize.height ?? lastUsed.height;
    const dpi = selectedItem?.documentSize.dpi ?? 72;
    const currentToolBackground = useToolStore.getState().backgroundColor;
    const fillColor = resolveBackgroundFillColor(lastUsed.backgroundPreset, currentToolBackground);
    const snapshot = await createBlankProjectSnapshot({ width, height, dpi, fillColor });
    const center = getBoardScreenCenter(state);
    const item = createManagedItem({
      name: getNextCanvasName(board),
      width,
      height,
      dpi,
      x: roundBoardValue(center.x - width * 0.5),
      y: roundBoardValue(center.y - height * 0.5),
      runtime: getCurrentRuntimeKind() === 'tauri' ? 'desktop-file' : 'web-managed',
      webObjectId: getCurrentRuntimeKind() === 'web' ? createId('canvasObject') : undefined,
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
          width,
          height,
          backgroundColor: fillColor,
        }),
      },
      managedSnapshots: {
        ...state.managedSnapshots,
        [item.id]: cloneProjectSnapshot(snapshot),
      },
      dirtyManagedItemIds: mergeDirtyRecord(state.dirtyManagedItemIds, [item.id]),
      dirtyPreviewItemIds: mergeDirtyRecord(state.dirtyPreviewItemIds, [item.id]),
    });
    scheduleAutosave(get, 'all');
    return true;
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
    set({
      currentBoard: {
        ...board,
        items: replaceItem(board.items, nextItem),
      },
    });
    scheduleAutosave(get, 'none');
  },
  toggleSnap: () => {
    const state = get();
    if (!state.currentBoard) return;
    set({ currentBoard: { ...state.currentBoard, snapEnabled: !state.currentBoard.snapEnabled } });
    scheduleAutosave(get, 'none');
  },
  toggleGrid: () => {
    const state = get();
    if (!state.currentBoard) return;
    set({ currentBoard: { ...state.currentBoard, gridEnabled: !state.currentBoard.gridEnabled } });
    scheduleAutosave(get, 'none');
  },
  deleteSelected: async () => {
    const state = get();
    const board = state.currentBoard;
    const selectedItem = getSelectedItem(state);
    if (!board || !selectedItem) return false;
    if (selectedItem.source.ownership === 'managed' && selectedItem.source.webObjectId) {
      await deleteWebManagedObject(selectedItem.source.webObjectId);
    }
    const nextItems = board.items.filter((item) => item.id !== selectedItem.id);
    const nextSelectedItemId = nextItems[nextItems.length - 1]?.id ?? null;
    const nextPreviewUrls = { ...state.previewUrls };
    delete nextPreviewUrls[selectedItem.id];
    const nextManagedSnapshots = { ...state.managedSnapshots };
    delete nextManagedSnapshots[selectedItem.id];
    set({
      currentBoard: {
        ...board,
        items: nextItems,
        lastOpenedItemId: nextSelectedItemId,
      },
      selectedItemId: nextSelectedItemId,
      previewUrls: nextPreviewUrls,
      managedSnapshots: nextManagedSnapshots,
      dirtyManagedItemIds: omitDirtyRecord(state.dirtyManagedItemIds, [selectedItem.id]),
      dirtyPreviewItemIds: omitDirtyRecord(state.dirtyPreviewItemIds, [selectedItem.id]),
    });
    scheduleAutosave(get, 'none');
    return true;
  },
  enterSelectedCanvas: async () => {
    let state = get();
    const board = state.currentBoard;
    const selectedItem = getSelectedItem(state);
    if (!board || !selectedItem) return false;
    if (selectedItem.source.ownership !== 'managed') return false;
    if (getCurrentRuntimeKind() === 'tauri') {
      const shouldWriteManagedSnapshot =
        state.isBoardTempPath ||
        !selectedItem.source.path ||
        Boolean(state.dirtyManagedItemIds[selectedItem.id]);
      await persistCurrentBoardState(get, set, false, shouldWriteManagedSnapshot ? 'all' : 'none');
      state = get();
    }
    const refreshedItem =
      state.currentBoard?.items.find((item) => item.id === selectedItem.id) ?? selectedItem;
    const sourcePath = refreshedItem.source.path ?? null;
    const sourceWebObjectId = refreshedItem.source.webObjectId ?? null;
    const linkedSession = createArtboardLinkedSession({
      boardId: board.boardId,
      boardPath: get().currentBoardPath,
      itemId: refreshedItem.id,
      viewport: get().currentBoard?.viewport ?? board.viewport,
      selectedItemId: refreshedItem.id,
      storageKind: board.storageKind,
      sourcePath,
      sourceWebObjectId,
      sourceFormat: refreshedItem.source.format,
      isBoardTempPath: get().isBoardTempPath,
    });
    activateLinkedCanvasEntry({
      get,
      set,
      item: refreshedItem,
      linkedSession,
      sourcePath,
      resolveProjectData: async () => {
        const cachedSnapshot = get().managedSnapshots[refreshedItem.id];
        if (cachedSnapshot) {
          return {
            projectData: cloneProjectSnapshot(cachedSnapshot),
            projectFilePath: sourcePath,
            sourceKind: 'memory',
          };
        }
        if (getCurrentRuntimeKind() === 'tauri' && sourcePath) {
          const projectData = await loadProjectSnapshotFromDesktopPath(sourcePath);
          return {
            projectData,
            projectFilePath: sourcePath,
            sourceKind: 'disk',
          };
        }
        return null;
      },
    });
    void persistRecentBoardReference({
      runtime: getCurrentRuntimeKind(),
      boardPath: get().currentBoardPath,
      boardId: get().currentBoard?.boardId ?? null,
      linkedSession,
    });
    return true;
  },
  returnToBoard: async () => {
    const state = get();
    const board = state.currentBoard;
    const linkedSession = state.linkedSession;
    if (!board || !linkedSession) return false;
    const item = board.items.find((candidate) => candidate.id === linkedSession.itemId);
    if (!item) return false;
    const finishReturnPerf = startArtboardPerf('return to board total', {
      item_id: item.id,
    });
    const documentState = useDocumentStore.getState();
    const canUseFastPath =
      !documentState.isDirty &&
      !state.pendingResizeSync &&
      documentState.width === item.documentSize.width &&
      documentState.height === item.documentSize.height &&
      documentState.dpi === item.documentSize.dpi;
    if (canUseFastPath) {
      set({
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
      });
      await persistRecentBoardReference({
        runtime: getCurrentRuntimeKind(),
        boardPath: get().currentBoardPath,
        boardId: get().currentBoard?.boardId ?? null,
        linkedSession: null,
      });
      finishReturnPerf({ status: 'success', path: 'fast' });
      return true;
    }
    const finishSnapshotBuildPerf = startArtboardPerf('return snapshot build', {
      item_id: item.id,
    });
    const snapshot = await buildCurrentProjectSnapshot({
      includeThumbnail: true,
      includeFlattenedImage: false,
    });
    finishSnapshotBuildPerf({ layer_count: snapshot.layers.length });
    if (getCurrentRuntimeKind() === 'tauri' && linkedSession.sourcePath) {
      const finishWriteProjectPerf = startArtboardPerf('return write project', {
        item_id: item.id,
      });
      await saveProjectSnapshotToTarget({
        targetPath: linkedSession.sourcePath,
        targetFormat: linkedSession.sourceFormat,
        projectData: snapshot,
        updateDocumentPath: true,
        markDocumentClean: true,
      });
      finishWriteProjectPerf({ status: 'success' });
    } else {
      useDocumentStore.getState().setDirty(false);
    }
    const { width, height, dpi } = getSnapshotDimensions(snapshot);
    const nextTransform =
      state.pendingResizeSync && state.pendingResizeSync.itemId === item.id
        ? syncTransformForResize({
            transform: item.transform,
            previousSize: {
              width: state.pendingResizeSync.previousWidth,
              height: state.pendingResizeSync.previousHeight,
            },
            nextSize: { width, height },
            anchor: state.pendingResizeSync.anchor,
          })
        : item.documentSize.width !== width || item.documentSize.height !== height
          ? syncTransformForResize({
              transform: item.transform,
              previousSize: {
                width: item.documentSize.width,
                height: item.documentSize.height,
              },
              nextSize: { width, height },
              anchor: 'center',
            })
          : item.transform;
    const nextItem: ArtboardItemV1 = {
      ...item,
      documentSize: { width, height, dpi },
      transform: nextTransform,
      preview: {
        ...item.preview,
        width,
        height,
        updatedAtMs: Date.now(),
        cacheKey: createId('preview'),
      },
    };
    const nextBoard: ArtboardDocumentV1 = {
      ...board,
      viewport: linkedSession.viewport,
      lastOpenedItemId: item.id,
      items: replaceItem(board.items, nextItem),
    };
    const shouldRewriteManagedSnapshot =
      getCurrentRuntimeKind() !== 'tauri' || !linkedSession.sourcePath;
    set({
      appMode: 'artboard-browse',
      currentBoard: nextBoard,
      selectedItemId: item.id,
      previewUrls: {
        ...state.previewUrls,
        [item.id]: resolvePreviewDataUrl({
          snapshot,
          fallbackTitle: item.name,
          width,
          height,
        }),
      },
      managedSnapshots: {
        ...state.managedSnapshots,
        [item.id]: cloneProjectSnapshot(snapshot),
      },
      dirtyManagedItemIds: shouldRewriteManagedSnapshot
        ? mergeDirtyRecord(state.dirtyManagedItemIds, [item.id])
        : omitDirtyRecord(state.dirtyManagedItemIds, [item.id]),
      dirtyPreviewItemIds: mergeDirtyRecord(state.dirtyPreviewItemIds, [item.id]),
      linkedSession: null,
      pendingResizeSync: null,
      canvasEntryState: 'idle',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
    });
    const saved = await persistCurrentBoardState(get, set, false, 'all');
    if (!saved) {
      scheduleAutosave(get, 'all');
    }
    await persistRecentBoardReference({
      runtime: getCurrentRuntimeKind(),
      boardPath: get().currentBoardPath,
      boardId: get().currentBoard?.boardId ?? null,
      linkedSession: null,
    });
    finishReturnPerf({ status: 'success', path: 'commit' });
    return true;
  },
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
      boardPath: get().currentBoardPath,
      boardId: get().currentBoard?.boardId ?? null,
      linkedSession: null,
    });
  },
}));
