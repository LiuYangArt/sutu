import type {
  ArtboardDocumentV1,
  ArtboardItemV1,
  ArtboardRuntimeBoardState,
  ArtboardRuntimePreviewEntry,
} from '@/artboard/types';
import { createId, resolvePreviewDataUrl } from '@/artboard/utils';
import type { ProjectDataV2 } from '@/platform/formats/types';

const ARTBOARD_DB_NAME = 'sutu-artboards';
const ARTBOARD_DB_VERSION = 1;
const BOARDS_STORE = 'boards';
const OBJECTS_STORE = 'objects';

/** Persisted content versions of one canvas (see the artboard content registry). */
export interface WorkspaceSyncItemRecord {
  /** Version of the canvas object stored in the workspace. */
  version: number;
  /** Version last written to the `.sutu` file at `sutuPath`. */
  persistedSutu: number;
}

export interface WorkspaceSyncRecord {
  boardVersion: number;
  boardPersistedSutu: number;
  /** `.sutu` file the `persistedSutu` versions refer to. */
  sutuPath: string | null;
  /**
   * Commit of `sutuPath` that the `persistedSutu` versions describe. Missing on records
   * written before it existed.
   */
  sutuCommitId?: string | null;
  items: Record<string, WorkspaceSyncItemRecord>;
}

interface PersistedArtboardBoardRecord {
  id: string;
  board: ArtboardDocumentV1;
  updatedAtMs: number;
  /** Incremented by every write; a mismatch means another writer touched the board. */
  writerRevision?: number;
  /** Missing on records written before content versions existed. */
  sync?: WorkspaceSyncRecord;
}

interface PersistedArtboardObjectRecord {
  id: string;
  objectType: 'canvas';
  project: ProjectDataV2;
  updatedAtMs: number;
}

export interface LoadedWorkspaceBoard {
  /** Snapshots exactly as stored (`number[]` in old records, `Uint8Array` in new ones). */
  runtimeBoard: ArtboardRuntimeBoardState;
  writerRevision: number;
  sync: WorkspaceSyncRecord | null;
}

export interface WorkspaceBoardCommit {
  board: ArtboardDocumentV1;
  /** Writer revision the caller last saw; the commit fails when the record differs. */
  expectedWriterRevision: number;
  sync: WorkspaceSyncRecord;
  putObjects: ReadonlyArray<{ objectId: string; project: ProjectDataV2 }>;
  deleteObjectIds: readonly string[];
}

/**
 * Copy of a workspace board kept before a `.sutu` file replaced it (plan §5.9 rule 4).
 * Holds the canvas snapshots themselves: the file may reuse the same object ids, so the
 * next workspace write overwrites the objects. One backup per board; a newer one replaces
 * it. Stored in the objects store under {@link boardBackupObjectId}.
 */
export interface WorkspaceBoardBackupRecord {
  id: string;
  objectType: 'board-backup';
  boardId: string;
  createdAtMs: number;
  board: ArtboardDocumentV1;
  sync: WorkspaceSyncRecord | null;
  /** Canvas snapshots by item id, as stored in the workspace. */
  managedSnapshots: Record<string, ProjectDataV2>;
}

export function boardBackupObjectId(boardId: string): string {
  return `board-backup:${boardId}`;
}

export interface WorkspaceBoardHead {
  writerRevision: number;
  sync: WorkspaceSyncRecord | null;
}

export class WorkspaceWriterConflictError extends Error {
  constructor(boardId: string, expected: number, actual: number) {
    super(
      `[artboard] Workspace board ${boardId} was written by another writer (expected revision ${expected}, found ${actual})`
    );
    this.name = 'WorkspaceWriterConflictError';
  }
}

export interface ArtboardWorkspaceRepo {
  /** Write the board record, changed canvas objects and deletions in one transaction. */
  commitBoard(commit: WorkspaceBoardCommit): Promise<{ writerRevision: number }>;
  loadWorkspaceBoard(boardId: string): Promise<LoadedWorkspaceBoard>;
  loadRuntimeBoard(boardId: string): Promise<ArtboardRuntimeBoardState>;
  readWriterRevision(boardId: string): Promise<number>;
  /** Writer revision and sync record of a stored board; `null` when it has no record. */
  readBoardHead(boardId: string): Promise<WorkspaceBoardHead | null>;
  /** Back up the stored board with its canvases in one transaction; false without a record. */
  backupBoard(boardId: string): Promise<boolean>;
  loadBoardBackup(boardId: string): Promise<WorkspaceBoardBackupRecord | null>;
  loadManagedObjectSnapshot(objectId: string): Promise<ProjectDataV2 | null>;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('[artboard] IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('[artboard] IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('[artboard] IndexedDB transaction aborted'));
  });
}

async function openArtboardWorkspaceDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('[artboard] IndexedDB is unavailable');
  }
  return await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(ARTBOARD_DB_NAME, ARTBOARD_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BOARDS_STORE)) {
        db.createObjectStore(BOARDS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(OBJECTS_STORE)) {
        db.createObjectStore(OBJECTS_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('[artboard] Failed to open artboard workspace DB'));
  });
}

function normalizeManagedItem(item: ArtboardItemV1): ArtboardItemV1 {
  if (item.source.ownership !== 'managed') {
    return item;
  }
  return {
    ...item,
    source: {
      ...item.source,
      runtime: 'web-managed',
      path: undefined,
      webObjectId: item.source.webObjectId ?? createId('canvasObject'),
    },
  };
}

/** Workspace form of a board: managed canvases are workspace objects with stable ids. */
export function normalizeBoardForWorkspace(board: ArtboardDocumentV1): ArtboardDocumentV1 {
  return {
    ...board,
    storageKind: 'web-managed',
    managedCanvasRoot: undefined,
    previewRoot: undefined,
    items: board.items.map(normalizeManagedItem),
  };
}

function createPreviewEntry(args: {
  item: ArtboardDocumentV1['items'][number];
  snapshot?: ProjectDataV2;
}): ArtboardRuntimePreviewEntry {
  return {
    itemId: args.item.id,
    dataUrl: resolvePreviewDataUrl({
      snapshot: args.snapshot,
      fallbackTitle: args.item.name,
      width: args.item.documentSize.width,
      height: args.item.documentSize.height,
    }),
  };
}

async function readBoardRecord(boardId: string): Promise<PersistedArtboardBoardRecord | null> {
  const db = await openArtboardWorkspaceDb();
  try {
    const transaction = db.transaction([BOARDS_STORE], 'readonly');
    const record = await requestToPromise(
      transaction.objectStore(BOARDS_STORE).get(boardId) as IDBRequest<
        PersistedArtboardBoardRecord | undefined
      >
    );
    return record ?? null;
  } finally {
    db.close();
  }
}

export const idbArtboardWorkspaceRepo: ArtboardWorkspaceRepo = {
  async commitBoard(commit) {
    const db = await openArtboardWorkspaceDb();
    const boardId = commit.board.boardId;
    const nextWriterRevision = commit.expectedWriterRevision + 1;
    let conflict: WorkspaceWriterConflictError | null = null;
    try {
      const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readwrite');
      const done = transactionDone(transaction);
      const boardsStore = transaction.objectStore(BOARDS_STORE);
      const objectsStore = transaction.objectStore(OBJECTS_STORE);
      const updatedAtMs = Date.now();
      const existingRequest = boardsStore.get(boardId) as IDBRequest<
        PersistedArtboardBoardRecord | undefined
      >;
      // Check and write inside the request callback so the transaction stays active.
      existingRequest.onsuccess = () => {
        const actual = existingRequest.result?.writerRevision ?? 0;
        if (actual !== commit.expectedWriterRevision) {
          conflict = new WorkspaceWriterConflictError(
            boardId,
            commit.expectedWriterRevision,
            actual
          );
          transaction.abort();
          return;
        }
        boardsStore.put({
          id: boardId,
          board: { ...commit.board, updatedAtMs },
          updatedAtMs,
          writerRevision: nextWriterRevision,
          sync: commit.sync,
        } satisfies PersistedArtboardBoardRecord);
        for (const object of commit.putObjects) {
          objectsStore.put({
            id: object.objectId,
            objectType: 'canvas',
            project: object.project,
            updatedAtMs,
          } satisfies PersistedArtboardObjectRecord);
        }
        for (const objectId of commit.deleteObjectIds) {
          objectsStore.delete(objectId);
        }
      };
      try {
        await done;
      } catch (error) {
        throw conflict ?? error;
      }
      return { writerRevision: nextWriterRevision };
    } finally {
      db.close();
    }
  },

  async loadWorkspaceBoard(boardId) {
    const db = await openArtboardWorkspaceDb();
    let boardRecord: PersistedArtboardBoardRecord | null = null;
    let normalizedBoard: ArtboardDocumentV1 | null = null;
    const managedSnapshots: Record<string, ProjectDataV2> = {};
    try {
      const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readonly');
      const done = transactionDone(transaction);
      const boardsStore = transaction.objectStore(BOARDS_STORE);
      const objectsStore = transaction.objectStore(OBJECTS_STORE);
      const boardRequest = boardsStore.get(boardId) as IDBRequest<
        PersistedArtboardBoardRecord | undefined
      >;
      // Issue object reads inside the board callback so everything runs in one transaction.
      boardRequest.onsuccess = () => {
        const record = boardRequest.result;
        if (!record?.board) return;
        boardRecord = record;
        const normalized = normalizeBoardForWorkspace(record.board);
        normalizedBoard = normalized;
        for (const item of normalized.items) {
          const objectId =
            item.source.ownership === 'managed' ? item.source.webObjectId : undefined;
          if (!objectId) continue;
          const objectRequest = objectsStore.get(objectId) as IDBRequest<
            PersistedArtboardObjectRecord | undefined
          >;
          objectRequest.onsuccess = () => {
            const project = objectRequest.result?.project;
            if (project) {
              managedSnapshots[item.id] = project;
            }
          };
        }
      };
      await done;
    } finally {
      db.close();
    }

    const loadedRecord = boardRecord as PersistedArtboardBoardRecord | null;
    const board = normalizedBoard as ArtboardDocumentV1 | null;
    if (!loadedRecord?.board || !board) {
      throw new Error('[artboard] Workspace board not found');
    }

    const previews: Record<string, ArtboardRuntimePreviewEntry> = {};
    for (const item of board.items) {
      previews[item.id] = createPreviewEntry({ item, snapshot: managedSnapshots[item.id] });
    }

    return {
      runtimeBoard: {
        board,
        boardPath: null,
        isBoardTempPath: false,
        previews,
        managedSnapshots,
        sutuSession: null,
      },
      writerRevision: loadedRecord.writerRevision ?? 0,
      sync: loadedRecord.sync ?? null,
    };
  },

  async loadRuntimeBoard(boardId) {
    return (await idbArtboardWorkspaceRepo.loadWorkspaceBoard(boardId)).runtimeBoard;
  },

  async readWriterRevision(boardId) {
    return (await readBoardRecord(boardId))?.writerRevision ?? 0;
  },

  async readBoardHead(boardId) {
    const record = await readBoardRecord(boardId);
    if (!record) return null;
    return { writerRevision: record.writerRevision ?? 0, sync: record.sync ?? null };
  },

  async backupBoard(boardId) {
    const db = await openArtboardWorkspaceDb();
    let backedUp = false;
    try {
      const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readwrite');
      const done = transactionDone(transaction);
      const objectsStore = transaction.objectStore(OBJECTS_STORE);
      const boardRequest = transaction.objectStore(BOARDS_STORE).get(boardId) as IDBRequest<
        PersistedArtboardBoardRecord | undefined
      >;
      // Only request callbacks inside the transaction, so it stays active until the put.
      boardRequest.onsuccess = () => {
        const record = boardRequest.result;
        if (!record) return;
        const managedSnapshots: Record<string, ProjectDataV2> = {};
        const objectItems = record.board.items.flatMap((item) =>
          item.source.ownership === 'managed' && item.source.webObjectId
            ? [{ itemId: item.id, objectId: item.source.webObjectId }]
            : []
        );
        const putBackup = () => {
          objectsStore.put({
            id: boardBackupObjectId(boardId),
            objectType: 'board-backup',
            boardId,
            createdAtMs: Date.now(),
            board: record.board,
            sync: record.sync ?? null,
            managedSnapshots,
          } satisfies WorkspaceBoardBackupRecord);
          backedUp = true;
        };
        let pending = objectItems.length;
        if (pending === 0) putBackup();
        for (const { itemId, objectId } of objectItems) {
          const objectRequest = objectsStore.get(objectId) as IDBRequest<
            PersistedArtboardObjectRecord | undefined
          >;
          objectRequest.onsuccess = () => {
            const project = objectRequest.result?.project;
            if (project) managedSnapshots[itemId] = project;
            pending -= 1;
            if (pending === 0) putBackup();
          };
        }
      };
      await done;
      return backedUp;
    } finally {
      db.close();
    }
  },

  async loadBoardBackup(boardId) {
    const db = await openArtboardWorkspaceDb();
    try {
      const transaction = db.transaction([OBJECTS_STORE], 'readonly');
      const record = await requestToPromise(
        transaction.objectStore(OBJECTS_STORE).get(boardBackupObjectId(boardId)) as IDBRequest<
          WorkspaceBoardBackupRecord | undefined
        >
      );
      return record ?? null;
    } finally {
      db.close();
    }
  },

  async loadManagedObjectSnapshot(objectId) {
    const db = await openArtboardWorkspaceDb();
    try {
      const transaction = db.transaction([OBJECTS_STORE], 'readonly');
      const objectRecord = await requestToPromise(
        transaction.objectStore(OBJECTS_STORE).get(objectId) as IDBRequest<
          PersistedArtboardObjectRecord | undefined
        >
      );
      return objectRecord?.project ?? null;
    } finally {
      db.close();
    }
  },
};
