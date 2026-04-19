import {
  buildCurrentProjectDirtyTilePayloadSnapshot,
  buildCurrentProjectSnapshot,
  cloneProjectSnapshot,
  getSnapshotDimensions,
  saveProjectSnapshotToTarget,
} from '@/artboard/projectBridge';
import { finishArtboardFlow, markArtboardFlow, startArtboardPerf } from '@/artboard/perf';
import { isSutuBoardPath } from '@/artboard/persistence';
import type {
  AppMode,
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
  createId,
  replaceItem,
  resolvePreviewDataUrl,
  syncTransformForResize,
} from '@/artboard/utils';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { useDocumentStore } from '@/stores/document';
import {
  primeDesktopCanvasProjectDataCache,
  type CachedDesktopCanvasProjectData,
} from '@/artboard/snapshotCache';

const WAIT_FOR_CANVAS_EXPORTS_MAX_FRAMES = 24;

type RuntimeKind = 'web' | 'tauri';

interface ReturnCommitStoreState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  previewUrls: Record<string, string>;
  managedSnapshots: Record<string, ProjectDataV2>;
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
}

interface ReturnCommitStorePatch extends Partial<ReturnCommitStoreState> {}

interface PersistBoardResult {
  saved: boolean;
  error?: string | null;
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

function mergeDirtyTileSnapshotForItem(
  current: Record<string, ArtboardManagedDirtyTileSnapshot>,
  itemId: string,
  snapshot: ArtboardManagedDirtyTileSnapshot | null | undefined
): Record<string, ArtboardManagedDirtyTileSnapshot> {
  if (!snapshot || !hasDirtyTileSnapshot(snapshot)) {
    return current;
  }
  return {
    ...current,
    [itemId]: cloneDirtyTileSnapshot(snapshot),
  };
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

function mergeDirtyTilePayloadSnapshotForItem(
  current: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>,
  itemId: string,
  snapshot: ArtboardManagedDirtyTilePayloadSnapshot | null | undefined
): Record<string, ArtboardManagedDirtyTilePayloadSnapshot> {
  if (!snapshot || !hasDirtyTilePayloadSnapshot(snapshot)) {
    return current;
  }
  return {
    ...current,
    [itemId]: cloneDirtyTilePayloadSnapshot(snapshot),
  };
}

function stripProjectSnapshotBinaryPayloads(snapshot: ProjectDataV2): ProjectDataV2 {
  return {
    ...snapshot,
    thumbnailPngBytes: undefined,
    flattenedPngBytes: undefined,
    layers: snapshot.layers.map((layer) => ({
      ...layer,
      layerPngBytes: undefined,
    })),
  };
}

function stripProjectSnapshotForSlimTilePersist(snapshot: ProjectDataV2): ProjectDataV2 {
  return {
    ...snapshot,
    layers: snapshot.layers.map((layer) => ({
      ...layer,
      layerPngBytes: undefined,
    })),
  };
}

function setItemSyncStatus(
  current: ArtboardItemSyncStatusMap,
  itemId: string,
  state: 'saving' | 'retrying' | 'unsynced',
  error: string | null
): ArtboardItemSyncStatusMap {
  return {
    ...current,
    [itemId]: {
      state,
      error,
      updatedAtMs: Date.now(),
    },
  };
}

function cloneCanvasProjectCacheEntry(snapshot: ProjectDataV2): CachedDesktopCanvasProjectData {
  return {
    projectData: cloneProjectSnapshot(snapshot),
    benchmarkSessionId: snapshot.benchmark?.sessionId,
  };
}
function resolveManagedSnapshotRewriteDecision(args: {
  runtime: RuntimeKind;
  linkedSession: ArtboardLinkedSessionState;
}): {
  isSutuBoardSession: boolean;
  shouldRewriteManagedSnapshot: boolean;
} {
  const isSutuBoardSession =
    args.runtime === 'tauri' &&
    !!args.linkedSession.boardPath &&
    isSutuBoardPath(args.linkedSession.boardPath);
  return {
    isSutuBoardSession,
    shouldRewriteManagedSnapshot:
      args.runtime !== 'tauri' || !args.linkedSession.sourcePath || isSutuBoardSession,
  };
}
function isReturnCommitActive(
  get: () => ReturnCommitStoreState,
  boardId: string,
  itemId: string,
  returnCommitSessionId: string
): boolean {
  const state = get();
  return (
    state.returnCommitState !== 'idle' &&
    state.returnCommitItemId === itemId &&
    state.returnCommitSessionId === returnCommitSessionId &&
    state.currentBoard?.boardId === boardId
  );
}

function shouldReleaseLinkedSession(
  state: ReturnCommitStoreState,
  linkedSession: ArtboardLinkedSessionState,
  returnCommitSessionId: string
): boolean {
  return (
    state.appMode === 'artboard-browse' &&
    state.returnCommitSessionId === returnCommitSessionId &&
    state.linkedSession?.boardId === linkedSession.boardId &&
    state.linkedSession?.itemId === linkedSession.itemId
  );
}

function createReturnCommitSettledPatch(args: {
  state: ReturnCommitStoreState;
  linkedSession: ArtboardLinkedSessionState;
  returnCommitSessionId: string;
  returnCommitError: string | null;
}): ReturnCommitStorePatch {
  const patch: ReturnCommitStorePatch = {
    returnCommitState: 'idle',
    returnCommitItemId: null,
    returnCommitSessionId: null,
    returnCommitError: args.returnCommitError,
  };
  if (shouldReleaseLinkedSession(args.state, args.linkedSession, args.returnCommitSessionId)) {
    patch.linkedSession = null;
  }
  return patch;
}

function canBuildSnapshotInBackground(): boolean {
  const win = window as Window & {
    __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
    __getThumbnailBytes?: () => Promise<number[] | undefined>;
  };
  return (
    typeof win.__getLayerImageBytes === 'function' && typeof win.__getThumbnailBytes === 'function'
  );
}

async function waitForCanvasExports(): Promise<void> {
  if (canBuildSnapshotInBackground()) {
    return;
  }
  for (let frame = 0; frame < WAIT_FOR_CANVAS_EXPORTS_MAX_FRAMES; frame += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (canBuildSnapshotInBackground()) {
      return;
    }
  }
  throw new Error('[artboard] Canvas exports were unavailable during background return commit');
}

function applySnapshotToBoard(args: {
  board: ArtboardDocumentV1;
  item: ArtboardItemV1;
  snapshot: ProjectDataV2;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): { nextBoard: ArtboardDocumentV1; nextItem: ArtboardItemV1; previewUrl: string } {
  const { width, height, dpi } = getSnapshotDimensions(args.snapshot);
  const nextTransform =
    args.pendingResizeSync && args.pendingResizeSync.itemId === args.item.id
      ? syncTransformForResize({
          transform: args.item.transform,
          previousSize: {
            width: args.pendingResizeSync.previousWidth,
            height: args.pendingResizeSync.previousHeight,
          },
          nextSize: { width, height },
          anchor: args.pendingResizeSync.anchor,
        })
      : args.item.documentSize.width !== width || args.item.documentSize.height !== height
        ? syncTransformForResize({
            transform: args.item.transform,
            previousSize: {
              width: args.item.documentSize.width,
              height: args.item.documentSize.height,
            },
            nextSize: { width, height },
            anchor: 'center',
          })
        : args.item.transform;

  const nextItem: ArtboardItemV1 = {
    ...args.item,
    documentSize: { width, height, dpi },
    transform: nextTransform,
    preview: {
      ...args.item.preview,
      width,
      height,
      updatedAtMs: Date.now(),
      cacheKey: createId('preview'),
    },
  };

  return {
    nextItem,
    nextBoard: {
      ...args.board,
      lastOpenedItemId: args.item.id,
      items: replaceItem(args.board.items, nextItem),
    },
    previewUrl: resolvePreviewDataUrl({
      snapshot: args.snapshot,
      fallbackTitle: args.item.name,
      width,
      height,
    }),
  };
}

export function canUseReturnFastPath(args: {
  isDirty: boolean;
  pendingResizeSync: ArtboardResizeSyncState | null;
  documentWidth: number;
  documentHeight: number;
  documentDpi: number;
  item: ArtboardItemV1;
}): boolean {
  return (
    !args.isDirty &&
    !args.pendingResizeSync &&
    args.documentWidth === args.item.documentSize.width &&
    args.documentHeight === args.item.documentSize.height &&
    args.documentDpi === args.item.documentSize.dpi
  );
}

function canUseSlimTileReturnSnapshot(args: {
  canUseTileNativeReturnCommit: boolean;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): boolean {
  return args.canUseTileNativeReturnCommit && !args.pendingResizeSync;
}

function resolveReturnSnapshotBuildOptions(args: {
  canUseTileNativeReturnCommit: boolean;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): {
  includeThumbnail: boolean;
  includeFlattenedImage: boolean;
  includeLayerPngBytes: boolean;
} {
  if (canUseSlimTileReturnSnapshot(args)) {
    return {
      includeThumbnail: true,
      includeFlattenedImage: true,
      includeLayerPngBytes: false,
    };
  }
  return {
    includeThumbnail: true,
    includeFlattenedImage: true,
    includeLayerPngBytes: true,
  };
}

function resolveBoardSnapshotForPersist(args: {
  snapshot: ProjectDataV2;
  canUseTileNativeReturnCommit: boolean;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): ProjectDataV2 {
  if (canUseSlimTileReturnSnapshot(args)) {
    return stripProjectSnapshotForSlimTilePersist(args.snapshot);
  }
  if (args.canUseTileNativeReturnCommit) {
    return stripProjectSnapshotBinaryPayloads(args.snapshot);
  }
  return args.snapshot;
}

async function maybeBuildReturnDirtyTilePayloadSnapshot(args: {
  canUseTileNativeReturnCommit: boolean;
  dirtyTileSnapshot: ArtboardManagedDirtyTileSnapshot | null | undefined;
}): Promise<ArtboardManagedDirtyTilePayloadSnapshot | null> {
  if (!args.canUseTileNativeReturnCommit || !args.dirtyTileSnapshot) {
    return null;
  }
  return buildCurrentProjectDirtyTilePayloadSnapshot(args.dirtyTileSnapshot);
}

export async function startBackgroundReturnCommit(args: {
  get: () => ReturnCommitStoreState;
  set: (partial: ReturnCommitStorePatch) => void;
  runtime: RuntimeKind;
  boardId: string;
  itemId: string;
  linkedSession: ArtboardLinkedSessionState;
  returnCommitSessionId: string;
  dirtyTileSnapshot?: ArtboardManagedDirtyTileSnapshot | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  persistBoard: () => Promise<PersistBoardResult>;
  initialSnapshot?: ProjectDataV2 | null;
  schedulePersistRetry: () => void;
  perfFlowId?: string | null;
}): Promise<void> {
  const finishReturnPerf = startArtboardPerf('return to board total', {
    item_id: args.itemId,
  });

  try {
    const { isSutuBoardSession, shouldRewriteManagedSnapshot } =
      resolveManagedSnapshotRewriteDecision({
        runtime: args.runtime,
        linkedSession: args.linkedSession,
      });
    const canUseTileNativeReturnCommit =
      isSutuBoardSession && hasDirtyTileSnapshot(args.dirtyTileSnapshot);
    const useSlimTileReturnSnapshot = canUseSlimTileReturnSnapshot({
      canUseTileNativeReturnCommit,
      pendingResizeSync: args.pendingResizeSync,
    });
    let snapshot = args.initialSnapshot ?? null;
    markArtboardFlow(args.perfFlowId, 'background-commit-start', {
      is_sutu_board_session: isSutuBoardSession,
      tile_native: canUseTileNativeReturnCommit,
      slim_tile_snapshot: useSlimTileReturnSnapshot,
    });
    let snapshotSource: 'built' | 'prebuilt' = 'prebuilt';

    if (!snapshot) {
      await waitForCanvasExports();
      if (!isReturnCommitActive(args.get, args.boardId, args.itemId, args.returnCommitSessionId)) {
        finishArtboardFlow(args.perfFlowId, 'cancelled', {
          status: 'skipped',
          phase: 'before-snapshot',
        });
        finishReturnPerf({ status: 'skipped', phase: 'before-snapshot' });
        return;
      }

      args.set({
        returnCommitState: 'building-snapshot',
        returnCommitError: null,
      });
      const snapshotBuildOptions = resolveReturnSnapshotBuildOptions({
        canUseTileNativeReturnCommit,
        pendingResizeSync: args.pendingResizeSync,
      });
      const finishSnapshotBuildPerf = startArtboardPerf('return snapshot build', {
        item_id: args.itemId,
      });
      snapshot = await buildCurrentProjectSnapshot(snapshotBuildOptions);
      finishSnapshotBuildPerf({
        layer_count: snapshot.layers.length,
        tile_native: canUseTileNativeReturnCommit,
        slim_tile_snapshot: useSlimTileReturnSnapshot,
      });
      snapshotSource = 'built';
    } else {
      console.info('[artboard] using prebuilt return snapshot', {
        itemId: args.itemId,
        layerCount: snapshot.layers.length,
        tileNative: canUseTileNativeReturnCommit,
      });
    }

    const boardSnapshot = resolveBoardSnapshotForPersist({
      snapshot,
      canUseTileNativeReturnCommit,
      pendingResizeSync: args.pendingResizeSync,
    });
    const dirtyTilePayloadSnapshot = await maybeBuildReturnDirtyTilePayloadSnapshot({
      canUseTileNativeReturnCommit,
      dirtyTileSnapshot: args.dirtyTileSnapshot,
    });
    markArtboardFlow(args.perfFlowId, 'snapshot-ready', {
      source: snapshotSource,
      layer_count: snapshot.layers.length,
      tile_native: canUseTileNativeReturnCommit,
      slim_tile_snapshot: useSlimTileReturnSnapshot,
      dirty_tile_payload_layer_count: Object.keys(dirtyTilePayloadSnapshot ?? {}).length,
    });

    if (!isReturnCommitActive(args.get, args.boardId, args.itemId, args.returnCommitSessionId)) {
      finishArtboardFlow(args.perfFlowId, 'cancelled', {
        status: 'skipped',
        phase: 'after-snapshot',
      });
      finishReturnPerf({ status: 'skipped', phase: 'after-snapshot' });
      return;
    }

    const shouldWriteSourceProject =
      args.runtime === 'tauri' && Boolean(args.linkedSession.sourcePath) && !isSutuBoardSession;
    if (shouldWriteSourceProject && args.linkedSession.sourcePath) {
      args.set({ returnCommitState: 'writing-project' });
      const finishWriteProjectPerf = startArtboardPerf('return write project', {
        item_id: args.itemId,
      });
      await saveProjectSnapshotToTarget({
        targetPath: args.linkedSession.sourcePath,
        targetFormat: args.linkedSession.sourceFormat,
        projectData: snapshot,
        updateDocumentPath: true,
        markDocumentClean: true,
      });
      finishWriteProjectPerf({ status: 'success' });
      markArtboardFlow(args.perfFlowId, 'legacy-source-write-complete', {
        target_path: args.linkedSession.sourcePath,
      });
    } else {
      useDocumentStore.getState().setDirty(false);
      markArtboardFlow(args.perfFlowId, 'legacy-source-write-skipped', {
        is_sutu_board_session: isSutuBoardSession,
      });
    }

    if (!isReturnCommitActive(args.get, args.boardId, args.itemId, args.returnCommitSessionId)) {
      finishArtboardFlow(args.perfFlowId, 'cancelled', {
        status: 'skipped',
        phase: 'after-project-write',
      });
      finishReturnPerf({ status: 'skipped', phase: 'after-project-write' });
      return;
    }

    const latestState = args.get();
    const latestBoard = latestState.currentBoard;
    const latestItem = latestBoard?.items.find((candidate) => candidate.id === args.itemId) ?? null;
    if (!latestBoard || !latestItem || !boardSnapshot) {
      const latestAfterMissingItem = args.get();
      if (latestAfterMissingItem.returnCommitSessionId === args.returnCommitSessionId) {
        args.set(
          createReturnCommitSettledPatch({
            state: latestAfterMissingItem,
            linkedSession: args.linkedSession,
            returnCommitSessionId: args.returnCommitSessionId,
            returnCommitError: null,
          })
        );
      }
      finishArtboardFlow(args.perfFlowId, 'artboard-selectable', {
        status: 'success',
        path: 'background-commit-missing-item',
      });
      finishReturnPerf({ status: 'success', path: 'background-commit-missing-item' });
      return;
    }

    const { nextBoard, previewUrl } = applySnapshotToBoard({
      board: latestBoard,
      item: latestItem,
      snapshot: snapshot ?? boardSnapshot,
      pendingResizeSync: args.pendingResizeSync,
    });

    console.info('[artboard-save-debug] return commit snapshot persist routing', {
      itemId: args.itemId,
      runtime: args.runtime,
      boardPath: args.linkedSession.boardPath,
      sourcePath: args.linkedSession.sourcePath,
      isSutuBoardSession,
      shouldRewriteManagedSnapshot,
      tileNative: canUseTileNativeReturnCommit,
      dirtyTilePayloadLayerCount: Object.keys(dirtyTilePayloadSnapshot ?? {}).length,
    });

    if (args.linkedSession.boardPath && snapshot) {
      primeDesktopCanvasProjectDataCache({
        boardPath: args.linkedSession.boardPath,
        itemId: args.itemId,
        projectData: snapshot,
        benchmarkSessionId: snapshot.benchmark?.sessionId,
      });
    }

    args.set({
      currentBoard: nextBoard,
      previewUrls: {
        ...latestState.previewUrls,
        [args.itemId]: previewUrl,
      },
      managedSnapshots: {
        ...latestState.managedSnapshots,
        [args.itemId]: cloneProjectSnapshot(boardSnapshot),
      },
      canvasProjectDataCache: snapshot
        ? {
            ...latestState.canvasProjectDataCache,
            [args.itemId]: cloneCanvasProjectCacheEntry(snapshot),
          }
        : latestState.canvasProjectDataCache,
      dirtyManagedItemIds: shouldRewriteManagedSnapshot
        ? mergeDirtyRecord(latestState.dirtyManagedItemIds, [args.itemId])
        : omitDirtyRecord(latestState.dirtyManagedItemIds, [args.itemId]),
      dirtyPreviewItemIds: mergeDirtyRecord(latestState.dirtyPreviewItemIds, [args.itemId]),
      pendingDirtyTilesByItem: mergeDirtyTileSnapshotForItem(
        latestState.pendingDirtyTilesByItem,
        args.itemId,
        args.dirtyTileSnapshot
      ),
      pendingDirtyTilePayloadsByItem: mergeDirtyTilePayloadSnapshotForItem(
        latestState.pendingDirtyTilePayloadsByItem,
        args.itemId,
        dirtyTilePayloadSnapshot
      ),
      itemSyncStatuses: setItemSyncStatus(
        latestState.itemSyncStatuses,
        args.itemId,
        'saving',
        null
      ),
      returnCommitState: 'saving-board',
      returnCommitError: null,
    });
    markArtboardFlow(args.perfFlowId, 'board-save-start', {
      should_rewrite_managed_snapshot: shouldRewriteManagedSnapshot,
      dirty_tile_payload_layer_count: Object.keys(dirtyTilePayloadSnapshot ?? {}).length,
      return_commit_state: 'saving-board',
    });

    const persistResult = await args.persistBoard();
    const returnCommitStillActive = isReturnCommitActive(
      args.get,
      args.boardId,
      args.itemId,
      args.returnCommitSessionId
    );
    if (!persistResult.saved && returnCommitStillActive) {
      args.schedulePersistRetry();
      const latestAfterPersist = args.get();
      args.set({
        itemSyncStatuses: setItemSyncStatus(
          latestAfterPersist.itemSyncStatuses,
          args.itemId,
          'retrying',
          persistResult.error ?? null
        ),
      });
    }
    markArtboardFlow(args.perfFlowId, 'board-save-complete', {
      saved: persistResult.saved,
      error: persistResult.error ?? null,
    });

    if (!returnCommitStillActive) {
      finishArtboardFlow(args.perfFlowId, 'cancelled', {
        status: 'skipped',
        phase: 'after-board-save',
      });
      finishReturnPerf({ status: 'skipped', phase: 'after-board-save' });
      return;
    }

    const latestAfterSave = args.get();
    args.set(
      createReturnCommitSettledPatch({
        state: latestAfterSave,
        linkedSession: args.linkedSession,
        returnCommitSessionId: args.returnCommitSessionId,
        returnCommitError: null,
      })
    );
    markArtboardFlow(args.perfFlowId, 'return-state-idle', {
      status: 'success',
      path: 'background-commit',
      return_commit_state: 'idle',
    });
    finishReturnPerf({ status: 'success', path: 'background-commit' });
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : '[artboard] Background return commit failed';
    const latestAfterError = args.get();
    if (latestAfterError.returnCommitSessionId === args.returnCommitSessionId) {
      args.set({
        itemSyncStatuses: setItemSyncStatus(
          latestAfterError.itemSyncStatuses,
          args.itemId,
          'unsynced',
          message
        ),
        ...createReturnCommitSettledPatch({
          state: latestAfterError,
          linkedSession: args.linkedSession,
          returnCommitSessionId: args.returnCommitSessionId,
          returnCommitError: message,
        }),
      });
    }
    console.error('[artboard] background return commit failed', error);
    finishArtboardFlow(args.perfFlowId, 'failed', {
      status: 'failed',
      error: message,
      path: 'background-commit',
    });
    finishReturnPerf({ status: 'failed', error: message, path: 'background-commit' });
  }
}
