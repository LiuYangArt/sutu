import type { ProjectDataV2 } from '@/platform/formats/types';
import type {
  ArtboardDesktopSnapshotWriteMode,
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
} from '@/artboard/types';

/**
 * Dirty bookkeeping for the two persistence targets:
 * - workspace (IndexedDB): `workspaceDirtyItemIds`
 * - `.sutu` file: `dirtyManagedItemIds`, `dirtyPreviewItemIds` and pending dirty tiles
 *
 * A persist run only settles items it actually wrote and whose snapshot object is still
 * the one it read at start. Every content change replaces `managedSnapshots[itemId]`, so
 * identity tells whether an item changed while the run was awaiting I/O.
 */
export interface ArtboardPersistDirtyState {
  managedSnapshots: Record<string, ProjectDataV2>;
  workspaceDirtyItemIds: Record<string, true>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
}

type SutuDirtyPatch = Pick<
  ArtboardPersistDirtyState,
  | 'dirtyManagedItemIds'
  | 'dirtyPreviewItemIds'
  | 'pendingDirtyTilesByItem'
  | 'pendingDirtyTilePayloadsByItem'
>;

/**
 * Pending `.sutu` tiles must accumulate across canvas returns until an explicit save.
 * `.sutu` loads overlay tile heads on the layer PNG, so dropping an earlier return's tiles
 * would leave an older tile head on top of a newer full snapshot.
 */
export function mergePendingDirtyTiles(
  previous: ArtboardManagedDirtyTileSnapshot | undefined,
  next: ArtboardManagedDirtyTileSnapshot
): ArtboardManagedDirtyTileSnapshot {
  const merged: ArtboardManagedDirtyTileSnapshot = { ...(previous ?? {}) };
  for (const [layerId, tiles] of Object.entries(next)) {
    const byKey = new Map((merged[layerId] ?? []).map((tile) => [`${tile.x},${tile.y}`, tile]));
    for (const tile of tiles) byKey.set(`${tile.x},${tile.y}`, tile);
    merged[layerId] = [...byKey.values()];
  }
  return merged;
}

/** Keeps the newest payload per layer tile; see {@link mergePendingDirtyTiles}. */
export function mergePendingDirtyTilePayloads(
  previous: ArtboardManagedDirtyTilePayloadSnapshot | undefined,
  next: ArtboardManagedDirtyTilePayloadSnapshot
): ArtboardManagedDirtyTilePayloadSnapshot {
  const merged: ArtboardManagedDirtyTilePayloadSnapshot = { ...(previous ?? {}) };
  for (const [layerId, payloads] of Object.entries(next)) {
    const byKey = new Map(
      (merged[layerId] ?? []).map((payload) => [`${payload.x},${payload.y}`, payload])
    );
    for (const payload of payloads) byKey.set(`${payload.x},${payload.y}`, payload);
    merged[layerId] = [...byKey.values()];
  }
  return merged;
}

function dropSettledItems<T>(args: {
  record: Record<string, T>;
  writtenItemIds: ReadonlySet<string>;
  start: Pick<ArtboardPersistDirtyState, 'managedSnapshots'>;
  live: Pick<ArtboardPersistDirtyState, 'managedSnapshots'>;
}): Record<string, T> {
  const next = { ...args.record };
  for (const itemId of Object.keys(next)) {
    if (
      args.writtenItemIds.has(itemId) &&
      args.live.managedSnapshots[itemId] === args.start.managedSnapshots[itemId]
    ) {
      delete next[itemId];
    }
  }
  return next;
}

function resolveWorkspaceWrittenItemIds(args: {
  writeMode: ArtboardDesktopSnapshotWriteMode;
  board: ArtboardDocumentV1;
  workspaceDirtyItemIds: Record<string, true>;
}): Set<string> {
  if (args.writeMode === 'none') return new Set();
  if (args.writeMode === 'all') return new Set(args.board.items.map((item) => item.id));
  return new Set(Object.keys(args.workspaceDirtyItemIds));
}

export function resolveSutuWrittenItemIds(args: {
  writeMode: Exclude<ArtboardDesktopSnapshotWriteMode, 'none'>;
  board: ArtboardDocumentV1;
  state: SutuDirtyPatch;
}): Set<string> {
  if (args.writeMode === 'all') return new Set(args.board.items.map((item) => item.id));
  return new Set([
    ...Object.keys(args.state.dirtyManagedItemIds),
    ...Object.keys(args.state.dirtyPreviewItemIds),
    ...Object.keys(args.state.pendingDirtyTilesByItem),
    ...Object.keys(args.state.pendingDirtyTilePayloadsByItem),
  ]);
}

function settleWorkspaceDirtyState(args: {
  start: ArtboardPersistDirtyState;
  live: ArtboardPersistDirtyState;
  writtenItemIds: ReadonlySet<string>;
}): Pick<ArtboardPersistDirtyState, 'workspaceDirtyItemIds'> {
  return {
    workspaceDirtyItemIds: dropSettledItems({ ...args, record: args.live.workspaceDirtyItemIds }),
  };
}

function settleSutuDirtyState(args: {
  start: ArtboardPersistDirtyState;
  live: ArtboardPersistDirtyState;
  writtenItemIds: ReadonlySet<string>;
}): SutuDirtyPatch {
  return {
    dirtyManagedItemIds: dropSettledItems({ ...args, record: args.live.dirtyManagedItemIds }),
    dirtyPreviewItemIds: dropSettledItems({ ...args, record: args.live.dirtyPreviewItemIds }),
    pendingDirtyTilesByItem: dropSettledItems({
      ...args,
      record: args.live.pendingDirtyTilesByItem,
    }),
    pendingDirtyTilePayloadsByItem: dropSettledItems({
      ...args,
      record: args.live.pendingDirtyTilePayloadsByItem,
    }),
  };
}

/**
 * Adopt the workspace normalization of a saved board (object ids, storage kind) without
 * reverting edits made to the live board while the save was running.
 */
function mergeSavedWorkspaceBoard(
  live: ArtboardDocumentV1 | null,
  saved: ArtboardDocumentV1
): ArtboardDocumentV1 | null {
  if (!live || live.boardId !== saved.boardId) return live;
  const savedItems = new Map(saved.items.map((item) => [item.id, item]));
  return {
    ...live,
    storageKind: saved.storageKind,
    managedCanvasRoot: saved.managedCanvasRoot,
    previewRoot: saved.previewRoot,
    updatedAtMs: saved.updatedAtMs,
    items: live.items.map((item) => {
      const savedItem = savedItems.get(item.id);
      if (!savedItem || item.source.ownership !== 'managed') return item;
      return {
        ...item,
        source: {
          ...item.source,
          runtime: savedItem.source.runtime,
          path: savedItem.source.path,
          webObjectId: item.source.webObjectId ?? savedItem.source.webObjectId,
        },
      };
    }),
  };
}

interface PersistSettlementState extends ArtboardPersistDirtyState {
  currentBoard: ArtboardDocumentV1 | null;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
}

/**
 * Store patch for a finished persist run. `start` is the state the run read before any
 * await, `live` the store after the writes completed.
 */
export function buildPersistSettlementPatch(args: {
  start: PersistSettlementState;
  /** Board as read at run start (non-null). */
  startBoard: ArtboardDocumentV1;
  live: PersistSettlementState;
  runtime: 'web' | 'tauri';
  writeMode: ArtboardDesktopSnapshotWriteMode;
  exportedBoardPath: string | null;
  /** Items written to `.sutu` by this run, or null when no `.sutu` write happened. */
  sutuWrittenItemIds: ReadonlySet<string> | null;
  savedBoard: ArtboardDocumentV1;
}): Partial<PersistSettlementState> {
  const { start, live } = args;
  const allItemIds = new Set(args.startBoard.items.map((item) => item.id));
  const workspaceWrittenItemIds = resolveWorkspaceWrittenItemIds({
    writeMode: args.writeMode,
    board: args.startBoard,
    workspaceDirtyItemIds: start.workspaceDirtyItemIds,
  });
  const workspacePatch = settleWorkspaceDirtyState({
    start,
    live,
    writtenItemIds: workspaceWrittenItemIds,
  });
  // Pending `.sutu` changes survive internal saves while a `.sutu` file is the target.
  // Without one, the next explicit save writes everything, so they can be dropped.
  const hasSutuTarget = args.runtime === 'tauri' && args.exportedBoardPath !== null;
  const sutuSettledItemIds = args.sutuWrittenItemIds ?? (hasSutuTarget ? null : allItemIds);
  const sutuPatch = sutuSettledItemIds
    ? settleSutuDirtyState({ start, live, writtenItemIds: sutuSettledItemIds })
    : {};
  const itemSyncStatuses = { ...live.itemSyncStatuses };
  for (const itemId of workspaceWrittenItemIds) {
    if (!workspacePatch.workspaceDirtyItemIds[itemId]) delete itemSyncStatuses[itemId];
  }
  return {
    ...workspacePatch,
    ...sutuPatch,
    currentBoard: mergeSavedWorkspaceBoard(live.currentBoard, args.savedBoard),
    itemSyncStatuses,
  };
}
