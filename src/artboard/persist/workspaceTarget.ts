import type {
  CanvasContentRegistry,
  DirtySet,
  PersistedVersions,
  LoadedBoardContent,
} from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot, toProjectData } from '@/artboard/content/snapshotCodec';
import type { ArtboardDocumentV1, ArtboardRuntimeBoardState } from '@/artboard/types';
import {
  idbArtboardWorkspaceRepo,
  normalizeBoardForWorkspace,
  type WorkspaceSyncRecord,
} from '@/workspace/repo/artboardWorkspaceRepo';

/**
 * Workspace (IndexedDB) persistence target. A write stores the board record (with the
 * content versions in `sync`), every dirty canvas object and pending deletions in one
 * transaction, guarded by the single-writer revision.
 */
interface WorkspaceWriter {
  boardId: string;
  writerRevision: number;
}

let writer: WorkspaceWriter | null = null;

/** Record which workspace revision this app instance owns for the loaded board. */
export function attachWorkspaceWriter(boardId: string, writerRevision: number): void {
  writer = { boardId, writerRevision };
}

export function resetWorkspaceWriterForTests(): void {
  writer = null;
}

export interface WorkspaceWriteContext {
  board: ArtboardDocumentV1 | null;
  /** `.sutu` file the persisted `.sutu` versions refer to. */
  sutuPath: string | null;
  /** Commit of that file the persisted `.sutu` versions describe. */
  sutuCommitId: string | null;
}

export interface WorkspaceWriteResult {
  writtenItemIds: string[];
}

function buildSyncRecord(args: {
  registry: CanvasContentRegistry;
  dirty: DirtySet;
  sutuPath: string | null;
  sutuCommitId: string | null;
}): WorkspaceSyncRecord {
  const writtenVersions = new Map(args.dirty.items.map((item) => [item.itemId, item.version]));
  const boardMeta = args.registry.getBoardMeta();
  const items: WorkspaceSyncRecord['items'] = {};
  for (const entry of args.registry.listEntries()) {
    // Record what this transaction makes durable, not the live version: a commit may
    // land while the write is in flight.
    const version = writtenVersions.get(entry.itemId) ?? entry.persisted.workspace;
    if (version <= 0) continue;
    items[entry.itemId] = { version, persistedSutu: entry.persisted.sutu };
  }
  return {
    boardVersion: args.dirty.boardVersion ?? boardMeta.persisted.workspace,
    boardPersistedSutu: boardMeta.persisted.sutu,
    sutuPath: args.sutuPath,
    sutuCommitId: args.sutuCommitId,
    items,
  };
}

/**
 * Write everything the workspace target is missing. Reads the dirty set and the board in
 * the same tick so both describe the same moment.
 */
export async function writeWorkspace(args: {
  registry: CanvasContentRegistry;
  readContext: () => WorkspaceWriteContext;
  /** Write the board record and sync versions even when no content is dirty. */
  force?: boolean;
}): Promise<WorkspaceWriteResult> {
  const { registry } = args;
  if (registry.getBoardId() === null) return { writtenItemIds: [] };
  if (!args.force && !registry.isDirty('workspace')) return { writtenItemIds: [] };
  const dirty = registry.collectDirty('workspace');
  const context = args.readContext();
  const board = context.board;
  if (!board || board.boardId !== dirty.boardId) {
    throw new Error(
      `[artboard] Workspace save for board ${dirty.boardId} found board ${board?.boardId ?? 'none'} in the store`
    );
  }
  if (!writer || writer.boardId !== board.boardId) {
    throw new Error(`[artboard] No workspace writer attached for board ${board.boardId}`);
  }
  const putObjects = dirty.items.map((item) => {
    const boardItem = board.items.find((candidate) => candidate.id === item.itemId);
    const objectId = boardItem?.source.webObjectId;
    if (!objectId) {
      throw new Error(`[artboard] Canvas ${item.itemId} has no workspace object id`);
    }
    if (!item.snapshot) {
      throw new Error(`[artboard] Canvas ${item.itemId} has no snapshot to write`);
    }
    return { objectId, project: toProjectData(item.snapshot) };
  });
  const sync = buildSyncRecord({
    registry,
    dirty,
    sutuPath: context.sutuPath,
    sutuCommitId: context.sutuCommitId,
  });
  const writerAtStart = writer;
  const result = await idbArtboardWorkspaceRepo.commitBoard({
    board: normalizeBoardForWorkspace(board),
    expectedWriterRevision: writerAtStart.writerRevision,
    sync,
    putObjects,
    deleteObjectIds: dirty.tombstones.flatMap((tombstone) =>
      tombstone.workspaceObjectId ? [tombstone.workspaceObjectId] : []
    ),
  });
  if (writer === writerAtStart) {
    writer = { boardId: writerAtStart.boardId, writerRevision: result.writerRevision };
  }
  registry.markPersisted('workspace', {
    epoch: dirty.epoch,
    boardVersion: dirty.boardVersion,
    items: dirty.items,
    tombstones: dirty.tombstones,
  });
  return { writtenItemIds: dirty.items.map((item) => item.itemId) };
}

const LEGACY_PERSISTED: PersistedVersions = { workspace: 1, sutu: 0 };

/** `.sutu` commit stored with the sync record, when it refers to the file opened now. */
export function resolveStoredSutuCommitId(
  sync: WorkspaceSyncRecord | null,
  sutuPath: string | null
): string | null {
  if (!sync || sutuPath === null || sync.sutuPath !== sutuPath) return null;
  return sync.sutuCommitId ?? null;
}

/**
 * Registry content for a board read back from the workspace. Records written before
 * content versions existed start at version 1, stored in the workspace, unsaved to `.sutu`.
 */
export function buildLoadedWorkspaceContent(args: {
  runtimeBoard: ArtboardRuntimeBoardState;
  sync: WorkspaceSyncRecord | null;
  /** `.sutu` path the app will treat as current; other paths reset `.sutu` versions. */
  sutuPath: string | null;
}): LoadedBoardContent {
  const { sync } = args;
  const sutuVersionsApply = sync !== null && sync.sutuPath === args.sutuPath;
  return {
    boardId: args.runtimeBoard.board.boardId,
    boardMeta: sync
      ? {
          version: sync.boardVersion,
          persisted: {
            workspace: sync.boardVersion,
            sutu: sutuVersionsApply ? sync.boardPersistedSutu : 0,
          },
        }
      : { version: 1, persisted: LEGACY_PERSISTED },
    items: Object.entries(args.runtimeBoard.managedSnapshots).map(([itemId, project]) => {
      const record = sync?.items[itemId];
      const version = record?.version ?? 1;
      return {
        itemId,
        snapshot: normalizeSnapshot(project, 'stored'),
        version,
        persisted: {
          workspace: version,
          sutu: record && sutuVersionsApply ? record.persistedSutu : 0,
        },
      };
    }),
  };
}
