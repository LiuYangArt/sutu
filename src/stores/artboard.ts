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
  ArtboardReturnCommitState,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
  ArtboardViewportState,
} from '@/artboard/types';
import {
  createTemporaryDesktopBoardPath,
  deleteWebManagedObject,
  getCurrentRuntimeKind,
  isSutuBoardPath,
  loadDesktopBoardRuntimeShell,
  loadManagedSnapshotTransportFromSutuBoard,
  loadPersistedArtboardSession,
  loadWebBoardRuntime,
  persistRecentBoardReference,
  saveDesktopBoardRuntime,
  saveWebBoardRuntime,
} from '@/artboard/persistence';
import {
  cloneProjectSnapshot,
  createBlankProjectSnapshot,
  loadProjectSnapshotFromDesktopPath,
} from '@/artboard/projectBridge';
import { toUint8Array, type ProjectDataV2 } from '@/platform/formats/types';
import { resolveStartupArtboardAppMode } from '@/artboard/startup';
import { getCanvasHydrationErrorMessage } from '@/artboard/canvasEntry';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
} from '@/artboard/linkedCanvasSession';
import { startArtboardPerf } from '@/artboard/perf';
import { enterSelectedCanvasAction, returnToBoardAction } from '@/artboard/storeCanvasNavigation';
import { materializeDesktopBoardShell } from '@/artboard/storeDesktopShell';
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
import { getCanvasDirtyTileSnapshot } from '@/stores/canvasDirtyTiles';
import {
  enqueueArtboardPersistJob,
  getArtboardPersistQueueStats,
  type ArtboardPersistTrigger,
} from '@/artboard/persistQueue';
import { clearArtboardAutosaveTimer, scheduleArtboardAutosave } from '@/artboard/storeAutosave';
import { resolveSutuCheckpointReason } from '@/artboard/sutuCheckpointPreference';

import {
  getCachedDesktopCanvasProjectData,
  primeDesktopCanvasProjectDataCache,
  primeDesktopManagedSnapshotCache,
  type CachedDesktopCanvasProjectData,
} from '@/artboard/snapshotCache';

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
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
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
function hasDirtyTileSnapshot(
  snapshot: ArtboardManagedDirtyTileSnapshot | null | undefined
): boolean {
  if (!snapshot) {
    return false;
  }
  return Object.values(snapshot).some((tiles) => tiles.length > 0);
}

function cloneDirtyTileSnapshot(
  snapshot: ArtboardManagedDirtyTileSnapshot
): ArtboardManagedDirtyTileSnapshot {
  return Object.fromEntries(
    Object.entries(snapshot)
      .filter(([, tiles]) => tiles.length > 0)
      .map(([layerId, tiles]) => [layerId, tiles.map((tile) => ({ x: tile.x, y: tile.y }))])
  );
}

function omitDirtyTileSnapshots(
  current: Record<string, ArtboardManagedDirtyTileSnapshot>,
  itemIds: Iterable<string>
): Record<string, ArtboardManagedDirtyTileSnapshot> {
  const next = { ...current };
  for (const itemId of itemIds) {
    delete next[itemId];
  }
  return next;
}
function hasDirtyTilePayloadSnapshot(
  snapshot: ArtboardManagedDirtyTilePayloadSnapshot | null | undefined
): boolean {
  if (!snapshot) {
    return false;
  }
  return Object.values(snapshot).some((payloads) => payloads.length > 0);
}

function cloneDirtyTilePayloadSnapshot(
  snapshot: ArtboardManagedDirtyTilePayloadSnapshot
): ArtboardManagedDirtyTilePayloadSnapshot {
  return Object.fromEntries(
    Object.entries(snapshot)
      .filter(([, payloads]) => payloads.length > 0)
      .map(([layerId, payloads]) => [
        layerId,
        payloads.map((payload) => ({
          ...payload,
        })),
      ])
  );
}

function omitDirtyTilePayloadSnapshots(
  current: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>,
  itemIds: Iterable<string>
): Record<string, ArtboardManagedDirtyTilePayloadSnapshot> {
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

function collectDirtyTilesByItem(
  state: Pick<ArtboardState, 'linkedSession' | 'pendingDirtyTilesByItem'>
): Record<string, ArtboardManagedDirtyTileSnapshot> {
  const pending = Object.fromEntries(
    Object.entries(state.pendingDirtyTilesByItem)
      .filter(([, snapshot]) => hasDirtyTileSnapshot(snapshot))
      .map(([itemId, snapshot]) => [itemId, cloneDirtyTileSnapshot(snapshot)])
  );
  if (!state.linkedSession) {
    return pending;
  }
  const liveSnapshot = getCanvasDirtyTileSnapshot();
  if (!hasDirtyTileSnapshot(liveSnapshot)) {
    return pending;
  }
  return {
    ...pending,
    [state.linkedSession.itemId]: cloneDirtyTileSnapshot(liveSnapshot),
  };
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
    | 'returnCommitState'
    | 'returnCommitItemId'
    | 'returnCommitSessionId'
    | 'returnCommitError'
    | 'sutuSession'
  >,
  options?: { preserveNavigationState?: boolean }
): void {
  set(buildMaterializedRuntimeBoardPatch(runtimeBoard, state, options));
}

function hasProjectSnapshotRasterPayload(projectData: ProjectDataV2): boolean {
  return projectData.layers.some((layer) => (toUint8Array(layer.layerPngBytes)?.length ?? 0) > 0);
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
  state: Pick<ArtboardState, 'linkedSession' | 'appMode' | 'returnCommitState'>
): boolean {
  return (
    state.linkedSession !== null ||
    state.appMode === 'canvas-edit' ||
    state.appMode === 'artboard-inline-edit' ||
    state.returnCommitState !== 'idle'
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
    if (runtime === 'tauri') {
      let targetPath = state.currentBoardPath;
      const previousTargetPath = state.currentBoardPath;
      const shouldPrompt = shouldPromptForDesktopBoardSave({
        saveAs,
        targetPath,
        isBoardTempPath: state.isBoardTempPath,
        trigger,
      });
      if (shouldPrompt) {
        targetPath = await save({
          title: 'Save Artboard',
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
      const shouldWriteAllManaged =
        writeMode === 'all' &&
        (!!saveAs || !previousTargetPath || previousTargetPath !== targetPath);
      const shouldWriteDirtyManaged = writeMode === 'all' || writeMode === 'dirty';
      const previewWriteMode = shouldWriteAllManaged
        ? 'all'
        : shouldWriteDirtyManaged
          ? 'dirty'
          : 'none';
      const managedSnapshotWriteMode = shouldWriteAllManaged
        ? 'all'
        : shouldWriteDirtyManaged
          ? 'dirty'
          : 'none';
      const dirtyManagedIds = Object.keys(state.dirtyManagedItemIds);
      const dirtyPreviewIds = Object.keys(state.dirtyPreviewItemIds);
      const dirtyTilesByItem = collectDirtyTilesByItem(state);
      const dirtyTilePayloadsByItem = Object.fromEntries(
        Object.entries(state.pendingDirtyTilePayloadsByItem)
          .filter(([, snapshot]) => hasDirtyTilePayloadSnapshot(snapshot))
          .map(([itemId, snapshot]) => [itemId, cloneDirtyTilePayloadSnapshot(snapshot)])
      );
      const isSutuTarget = isSutuBoardPath(targetPath);
      console.info('[artboard-save-debug] persist board request', {
        trigger,
        writeMode,
        targetPath,
        previousTargetPath,
        isSutuTarget,
        managedSnapshotWriteMode,
        previewWriteMode,
        dirtyManagedIds,
        dirtyPreviewIds,
        dirtyTileItemIds: Object.keys(dirtyTilesByItem),
        dirtyTilePayloadItemIds: Object.keys(dirtyTilePayloadsByItem),
      });
      const checkpointReason = resolveSutuCheckpointReason({
        isSutuTarget,
        enableSutuInternalCheckpoints:
          useSettingsStore.getState().general.enableSutuInternalCheckpoints,
        trigger,
      });
      const runtimeBoard = await saveDesktopBoardRuntime(
        {
          board: state.currentBoard,
          boardPath: state.currentBoardPath,
          isBoardTempPath: state.isBoardTempPath,
          previews: Object.fromEntries(
            Object.entries(state.persistedPreviewDataUrls).map(([itemId, dataUrl]) => [
              itemId,
              { itemId, dataUrl },
            ])
          ),
          managedSnapshots: state.managedSnapshots,
          sutuSession: state.sutuSession,
        },
        targetPath,
        false,
        {
          managedSnapshotWriteMode,
          previewWriteMode,
          dirtyItemIds: dirtyManagedIds,
          dirtyPreviewItemIds: dirtyPreviewIds,
          dirtyTilesByItem,
          dirtyTilePayloadsByItem,
          checkpointReason,
          keepCheckpointCount: useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit,
        }
      );
      const liveState = get();
      materializeRuntimeBoard(set, runtimeBoard, liveState, {
        preserveNavigationState: shouldPreserveNavigationState(liveState),
      });
      await persistRecentBoardReference({
        runtime,
        boardPath: runtimeBoard.boardPath,
        boardId: runtimeBoard.board.boardId,
        linkedSession: get().linkedSession,
      });
      const boardItemIds = state.currentBoard.items.map((item) => item.id);
      const clearedSyncItemIds =
        shouldWriteAllManaged || managedSnapshotWriteMode === 'all' || previewWriteMode === 'all'
          ? boardItemIds
          : Array.from(new Set([...dirtyManagedIds, ...dirtyPreviewIds]));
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
        pendingDirtyTilesByItem:
          shouldWriteAllManaged || managedSnapshotWriteMode === 'all'
            ? {}
            : managedSnapshotWriteMode === 'dirty'
              ? omitDirtyTileSnapshots(state.pendingDirtyTilesByItem, dirtyManagedIds)
              : state.pendingDirtyTilesByItem,
        pendingDirtyTilePayloadsByItem:
          shouldWriteAllManaged || managedSnapshotWriteMode === 'all'
            ? {}
            : managedSnapshotWriteMode === 'dirty'
              ? omitDirtyTilePayloadSnapshots(state.pendingDirtyTilePayloadsByItem, dirtyManagedIds)
              : state.pendingDirtyTilePayloadsByItem,
        itemSyncStatuses: omitItemSyncStatuses(state.itemSyncStatuses, clearedSyncItemIds),
      });
      finishPersistPerf({
        status: 'success',
        runtime: 'tauri',
        target_path: targetPath,
        is_sutu_target: isSutuTarget,
        managed_snapshot_write_mode: managedSnapshotWriteMode,
        preview_write_mode: previewWriteMode,
        dirty_item_count: dirtyManagedIds.length,
        dirty_preview_count: dirtyPreviewIds.length,
        dirty_tile_item_count: Object.keys(dirtyTilesByItem).length,
        dirty_tile_payload_item_count: Object.keys(dirtyTilePayloadsByItem).length,
        queue_after: getArtboardPersistQueueStats(),
      });
      return true;
    }
    const runtimeBoard = await saveWebBoardRuntime({
      board: state.currentBoard,
      boardPath: null,
      isBoardTempPath: false,
      previews: Object.fromEntries(
        Object.entries(state.persistedPreviewDataUrls).map(([itemId, dataUrl]) => [
          itemId,
          { itemId, dataUrl },
        ])
      ),
      managedSnapshots: state.managedSnapshots,
      sutuSession: state.sutuSession,
    });
    const liveState = get();
    materializeRuntimeBoard(set, runtimeBoard, liveState, {
      preserveNavigationState: shouldPreserveNavigationState(liveState),
    });
    await persistRecentBoardReference({
      runtime,
      boardPath: null,
      boardId: runtimeBoard.board.boardId,
      linkedSession: get().linkedSession,
    });
    const boardItemIds = state.currentBoard.items.map((item) => item.id);
    set({
      isSaving: false,
      itemSyncStatuses: omitItemSyncStatuses(state.itemSyncStatuses, boardItemIds),
    });
    finishPersistPerf({
      status: 'success',
      runtime: 'web',
      board_id: runtimeBoard.board.boardId,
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
  returnCommitState: 'idle',
  returnCommitItemId: null,
  returnCommitSessionId: null,
  returnCommitError: null,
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
      returnCommitState: 'idle',
      returnCommitItemId: null,
      returnCommitSessionId: null,
      returnCommitError: null,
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
      const runtimeBoard = await loadDesktopBoardRuntimeShell(path);
      materializeDesktopBoardShell({ get, set, runtimeBoard });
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
  restoreOnStartup: async () => {
    const runtime = getCurrentRuntimeKind();
    const session = loadPersistedArtboardSession();
    const finishStartupRestorePerf = startArtboardPerf('startup restore total', { runtime });
    try {
      if (runtime === 'tauri' && session.linkedSession?.boardPath) {
        const runtimeBoard = await loadDesktopBoardRuntimeShell(session.linkedSession.boardPath);
        materializeDesktopBoardShell({ get, set, runtimeBoard });
        const linked = session.linkedSession;
        const item = runtimeBoard.board.items.find((candidate) => candidate.id === linked.itemId);
        const linkedSourcePath = linked.sourcePath;
        const cachedSnapshot = item
          ? (runtimeBoard.managedSnapshots[item.id] ?? get().managedSnapshots[item.id])
          : undefined;
        const canRestoreFromSutuBoard = Boolean(
          item && linked.boardPath && isSutuBoardPath(linked.boardPath)
        );
        if (item && (linkedSourcePath || cachedSnapshot || canRestoreFromSutuBoard)) {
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
              const shouldUseSutuTransport = Boolean(
                linked.boardPath && isSutuBoardPath(linked.boardPath)
              );
              const cachedCanvasProjectInStore = get().canvasProjectDataCache[item.id];
              if (
                cachedCanvasProjectInStore &&
                (!shouldUseSutuTransport ||
                  cachedCanvasProjectInStore.layerImagePayloads ||
                  hasProjectSnapshotRasterPayload(cachedCanvasProjectInStore.projectData))
              ) {
                return {
                  projectData: cloneProjectSnapshot(cachedCanvasProjectInStore.projectData),
                  projectFilePath: linkedSourcePath,
                  sourceKind: 'memory',
                  cacheState: 'warm',
                  cacheSource: 'store-canvas-project',
                  layerImagePayloads: cachedCanvasProjectInStore.layerImagePayloads
                    ? structuredClone(cachedCanvasProjectInStore.layerImagePayloads)
                    : undefined,
                  benchmarkSessionId: cachedCanvasProjectInStore.benchmarkSessionId,
                };
              }
              const memorySnapshot = get().managedSnapshots[item.id] ?? cachedSnapshot;
              if (
                memorySnapshot &&
                (!shouldUseSutuTransport || hasProjectSnapshotRasterPayload(memorySnapshot))
              ) {
                if (linked.boardPath && hasProjectSnapshotRasterPayload(memorySnapshot)) {
                  primeDesktopManagedSnapshotCache(linked.boardPath, item.id, memorySnapshot);
                }
                return {
                  projectData: cloneProjectSnapshot(memorySnapshot),
                  projectFilePath: linkedSourcePath,
                  sourceKind: 'memory',
                  cacheState: 'warm',
                  cacheSource: 'startup-memory',
                };
              }
              if (linked.boardPath) {
                const cachedCanvasProject = getCachedDesktopCanvasProjectData(
                  linked.boardPath,
                  item.id
                );
                if (
                  cachedCanvasProject &&
                  (!shouldUseSutuTransport ||
                    cachedCanvasProject.layerImagePayloads ||
                    hasProjectSnapshotRasterPayload(cachedCanvasProject.projectData))
                ) {
                  return {
                    projectData: cachedCanvasProject.projectData,
                    projectFilePath: linkedSourcePath,
                    sourceKind: 'memory',
                    cacheState: 'warm',
                    cacheSource: 'desktop-canvas-project',
                    layerImagePayloads: cachedCanvasProject.layerImagePayloads,
                    benchmarkSessionId: cachedCanvasProject.benchmarkSessionId,
                  };
                }
              }
              if (linked.boardPath && isSutuBoardPath(linked.boardPath)) {
                const transport = await loadManagedSnapshotTransportFromSutuBoard(
                  linked.boardPath,
                  item.id
                );
                if (transport) {
                  set({
                    managedSnapshots: {
                      ...get().managedSnapshots,
                      [item.id]: cloneProjectSnapshot(transport.projectShell),
                    },
                    canvasProjectDataCache: {
                      ...get().canvasProjectDataCache,
                      [item.id]: cloneCanvasProjectCacheEntry({
                        projectData: transport.projectShell,
                        layerImagePayloads: transport.rasterLayers,
                        benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
                      }),
                    },
                  });
                  primeDesktopCanvasProjectDataCache({
                    boardPath: linked.boardPath,
                    itemId: item.id,
                    projectData: transport.projectShell,
                    layerImagePayloads: transport.rasterLayers,
                    benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
                  });
                  return {
                    projectData: transport.projectShell,
                    projectFilePath: linkedSourcePath,
                    sourceKind: 'disk',
                    cacheState: 'cold',
                    cacheSource: 'sutu-transport',
                    layerImagePayloads: transport.rasterLayers,
                    benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
                  };
                }
              }
              if (!linkedSourcePath) {
                return null;
              }
              const projectData = await loadProjectSnapshotFromDesktopPath(linkedSourcePath);
              set({
                canvasProjectDataCache: {
                  ...get().canvasProjectDataCache,
                  [item.id]: cloneCanvasProjectCacheEntry({
                    projectData,
                    benchmarkSessionId: projectData.benchmark?.sessionId,
                  }),
                },
              });
              if (linked.boardPath) {
                primeDesktopManagedSnapshotCache(linked.boardPath, item.id, projectData);
              }
              return {
                projectData,
                projectFilePath: linkedSourcePath,
                sourceKind: 'disk',
                cacheState: 'cold',
                cacheSource: 'desktop-file',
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
        materializeRuntimeBoard(set, runtimeBoard, get());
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
      if (runtime === 'tauri' && session.recentDesktopBoardPath) {
        const runtimeBoard = await loadDesktopBoardRuntimeShell(session.recentDesktopBoardPath);
        materializeDesktopBoardShell({ get, set, runtimeBoard });
        await persistRecentBoardReference({
          runtime: 'tauri',
          boardPath: runtimeBoard.boardPath,
          boardId: runtimeBoard.board.boardId,
          linkedSession: null,
        });

        finishStartupRestorePerf({ status: 'success', mode: 'recent-board' });
        return true;
      }
      if (runtime === 'web' && session.recentWebBoardId) {
        const runtimeBoard = await loadWebBoardRuntime(session.recentWebBoardId);
        materializeRuntimeBoard(set, runtimeBoard, get());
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
          returnCommitState: 'idle',
          returnCommitItemId: null,
          returnCommitSessionId: null,
          returnCommitError: null,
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
      returnCommitState: 'idle',
      returnCommitItemId: null,
      returnCommitSessionId: null,
      returnCommitError: null,
    });
    await persistRecentBoardReference({
      runtime: getCurrentRuntimeKind(),
      boardPath: get().currentBoardPath,
      boardId: get().currentBoard?.boardId ?? null,
      linkedSession: null,
    });
  },
}));
