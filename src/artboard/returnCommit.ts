import {
  buildCurrentProjectDirtyTilePayloadSnapshot,
  buildCurrentProjectSnapshot,
  cloneProjectSnapshot,
  getSnapshotDimensions,
  saveProjectSnapshotToTarget,
} from '@/artboard/projectBridge';
import { startArtboardPerf } from '@/artboard/perf';
import { isSutuBoardPath } from '@/artboard/persistence';
import type {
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

const WAIT_FOR_CANVAS_EXPORTS_MAX_FRAMES = 24;

type RuntimeKind = 'web' | 'tauri';

interface ReturnCommitStoreState {
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  previewUrls: Record<string, string>;
  managedSnapshots: Record<string, ProjectDataV2>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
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
          x: payload.x,
          y: payload.y,
          rgbaBytes: [...payload.rgbaBytes],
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

function stripProjectSnapshotLayerBytes(snapshot: ProjectDataV2): ProjectDataV2 {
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
  itemId: string
): boolean {
  const state = get();
  return (
    state.returnCommitState !== 'idle' &&
    state.returnCommitItemId === itemId &&
    state.currentBoard?.boardId === boardId
  );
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

export async function startBackgroundReturnCommit(args: {
  get: () => ReturnCommitStoreState;
  set: (partial: ReturnCommitStorePatch) => void;
  runtime: RuntimeKind;
  boardId: string;
  itemId: string;
  linkedSession: ArtboardLinkedSessionState;
  dirtyTileSnapshot?: ArtboardManagedDirtyTileSnapshot | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  persistBoard: () => Promise<PersistBoardResult>;
  initialSnapshot?: ProjectDataV2 | null;
  schedulePersistRetry: () => void;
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
    let snapshot = args.initialSnapshot ?? null;
    let boardSnapshot = snapshot;
    let dirtyTilePayloadSnapshot: ArtboardManagedDirtyTilePayloadSnapshot | null = null;

    if (!snapshot) {
      await waitForCanvasExports();
      if (!isReturnCommitActive(args.get, args.boardId, args.itemId)) {
        finishReturnPerf({ status: 'skipped', phase: 'before-snapshot' });
        return;
      }

      args.set({
        returnCommitState: 'building-snapshot',
        returnCommitError: null,
      });
      const finishSnapshotBuildPerf = startArtboardPerf('return snapshot build', {
        item_id: args.itemId,
      });
      const mustKeepFullSnapshotForSourceWrite =
        canUseTileNativeReturnCommit && Boolean(args.linkedSession.sourcePath);
      snapshot = await buildCurrentProjectSnapshot({
        includeThumbnail: true,
        includeFlattenedImage: false,
        includeLayerPngBytes: !canUseTileNativeReturnCommit || mustKeepFullSnapshotForSourceWrite,
      });
      boardSnapshot = canUseTileNativeReturnCommit
        ? stripProjectSnapshotLayerBytes(snapshot)
        : snapshot;
      if (canUseTileNativeReturnCommit && args.dirtyTileSnapshot) {
        dirtyTilePayloadSnapshot = await buildCurrentProjectDirtyTilePayloadSnapshot(
          args.dirtyTileSnapshot
        );
      }
      finishSnapshotBuildPerf({
        layer_count: snapshot.layers.length,
        tile_native: canUseTileNativeReturnCommit,
      });
    } else {
      boardSnapshot = canUseTileNativeReturnCommit
        ? stripProjectSnapshotLayerBytes(snapshot)
        : snapshot;
      if (canUseTileNativeReturnCommit && args.dirtyTileSnapshot) {
        dirtyTilePayloadSnapshot = await buildCurrentProjectDirtyTilePayloadSnapshot(
          args.dirtyTileSnapshot
        );
      }
      console.info('[artboard] using prebuilt return snapshot', {
        itemId: args.itemId,
        layerCount: snapshot.layers.length,
        tileNative: canUseTileNativeReturnCommit,
      });
    }

    if (!isReturnCommitActive(args.get, args.boardId, args.itemId)) {
      finishReturnPerf({ status: 'skipped', phase: 'after-snapshot' });
      return;
    }

    if (args.runtime === 'tauri' && args.linkedSession.sourcePath) {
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
    } else {
      useDocumentStore.getState().setDirty(false);
    }

    if (!isReturnCommitActive(args.get, args.boardId, args.itemId)) {
      finishReturnPerf({ status: 'skipped', phase: 'after-project-write' });
      return;
    }

    const latestState = args.get();
    const latestBoard = latestState.currentBoard;
    const latestItem = latestBoard?.items.find((candidate) => candidate.id === args.itemId) ?? null;
    if (!latestBoard || !latestItem || !boardSnapshot) {
      args.set({
        linkedSession: null,
        returnCommitState: 'idle',
        returnCommitItemId: null,
        returnCommitError: null,
      });
      finishReturnPerf({ status: 'success', path: 'background-commit-missing-item' });
      return;
    }

    const { nextBoard, previewUrl } = applySnapshotToBoard({
      board: latestBoard,
      item: latestItem,
      snapshot: boardSnapshot,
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

    const persistResult = await args.persistBoard();
    if (!persistResult.saved) {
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

    if (!isReturnCommitActive(args.get, args.boardId, args.itemId)) {
      finishReturnPerf({ status: 'skipped', phase: 'after-board-save' });
      return;
    }

    args.set({
      linkedSession: null,
      returnCommitState: 'idle',
      returnCommitItemId: null,
      returnCommitError: null,
    });
    finishReturnPerf({ status: 'success', path: 'background-commit' });
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : '[artboard] Background return commit failed';
    args.set({
      itemSyncStatuses: setItemSyncStatus(
        args.get().itemSyncStatuses,
        args.itemId,
        'unsynced',
        message
      ),
      linkedSession: null,
      returnCommitState: 'idle',
      returnCommitItemId: null,
      returnCommitError: message,
    });
    console.error('[artboard] background return commit failed', error);
    finishReturnPerf({ status: 'failed', error: message, path: 'background-commit' });
  }
}
