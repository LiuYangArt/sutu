import { cloneProjectSnapshot } from '@/artboard/projectBridge';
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

interface PersistedArtboardBoardRecord {
  id: string;
  board: ArtboardDocumentV1;
  updatedAtMs: number;
}

interface PersistedArtboardObjectRecord {
  id: string;
  objectType: 'canvas';
  project: ProjectDataV2;
  updatedAtMs: number;
}

export interface SaveRuntimeBoardOptions {
  managedSnapshotItemIdsToPersist?: readonly string[];
}

export interface ArtboardWorkspaceRepo {
  saveRuntimeBoard(
    state: ArtboardRuntimeBoardState,
    options?: SaveRuntimeBoardOptions
  ): Promise<ArtboardRuntimeBoardState>;
  loadRuntimeBoard(boardId: string): Promise<ArtboardRuntimeBoardState>;
  loadManagedObjectSnapshot(objectId: string): Promise<ProjectDataV2 | null>;
  deleteManagedObject(objectId: string): Promise<void>;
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

function normalizeBoardForWorkspace(board: ArtboardDocumentV1): ArtboardDocumentV1 {
  return {
    ...board,
    updatedAtMs: Date.now(),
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

export const idbArtboardWorkspaceRepo: ArtboardWorkspaceRepo = {
  async saveRuntimeBoard(state, options) {
    const managedSnapshotItemIdsToPersist = options?.managedSnapshotItemIdsToPersist
      ? new Set(options.managedSnapshotItemIdsToPersist)
      : null;
    const db = await openArtboardWorkspaceDb();
    const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readwrite');
    const boardsStore = transaction.objectStore(BOARDS_STORE);
    const objectsStore = transaction.objectStore(OBJECTS_STORE);
    const normalizedBoard = normalizeBoardForWorkspace(state.board);

    boardsStore.put({
      id: normalizedBoard.boardId,
      board: normalizedBoard,
      updatedAtMs: normalizedBoard.updatedAtMs,
    } satisfies PersistedArtboardBoardRecord);

    for (const item of normalizedBoard.items) {
      if (item.source.ownership !== 'managed' || !item.source.webObjectId) {
        continue;
      }
      if (managedSnapshotItemIdsToPersist && !managedSnapshotItemIdsToPersist.has(item.id)) {
        continue;
      }
      const snapshot = state.managedSnapshots[item.id];
      if (!snapshot) {
        continue;
      }
      objectsStore.put({
        id: item.source.webObjectId,
        objectType: 'canvas',
        project: cloneProjectSnapshot(snapshot),
        updatedAtMs: Date.now(),
      } satisfies PersistedArtboardObjectRecord);
    }

    await transactionDone(transaction);
    db.close();

    return {
      ...state,
      board: normalizedBoard,
      isBoardTempPath: false,
    };
  },

  async loadRuntimeBoard(boardId) {
    const db = await openArtboardWorkspaceDb();
    const transaction = db.transaction([BOARDS_STORE], 'readonly');
    const boardsStore = transaction.objectStore(BOARDS_STORE);
    const boardRecord = await requestToPromise(
      boardsStore.get(boardId) as IDBRequest<PersistedArtboardBoardRecord | undefined>
    );
    if (!boardRecord?.board) {
      db.close();
      throw new Error('[artboard] Workspace board not found');
    }
    db.close();

    const managedSnapshots: Record<string, ProjectDataV2> = {};
    const previews: Record<string, ArtboardRuntimePreviewEntry> = {};
    const normalizedBoard = normalizeBoardForWorkspace(boardRecord.board);
    const resolvedItems = await Promise.all(
      normalizedBoard.items.map(async (item) => {
        const normalizedItem = normalizeManagedItem(item);
        if (normalizedItem.source.ownership !== 'managed' || !normalizedItem.source.webObjectId) {
          previews[normalizedItem.id] = createPreviewEntry({ item: normalizedItem });
          return normalizedItem;
        }

        const snapshot =
          (await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(
            normalizedItem.source.webObjectId
          )) ?? undefined;
        if (snapshot) {
          managedSnapshots[normalizedItem.id] = snapshot;
        }
        previews[normalizedItem.id] = createPreviewEntry({ item: normalizedItem, snapshot });
        return normalizedItem;
      })
    );

    return {
      board: {
        ...normalizedBoard,
        items: resolvedItems,
      },
      boardPath: null,
      isBoardTempPath: false,
      previews,
      managedSnapshots,
      sutuSession: null,
    };
  },

  async loadManagedObjectSnapshot(objectId) {
    const db = await openArtboardWorkspaceDb();
    const transaction = db.transaction([OBJECTS_STORE], 'readonly');
    const objectRecord = await requestToPromise(
      transaction.objectStore(OBJECTS_STORE).get(objectId) as IDBRequest<
        PersistedArtboardObjectRecord | undefined
      >
    );
    db.close();
    return objectRecord?.project ? cloneProjectSnapshot(objectRecord.project) : null;
  },

  async deleteManagedObject(objectId) {
    const db = await openArtboardWorkspaceDb();
    const transaction = db.transaction([OBJECTS_STORE], 'readwrite');
    transaction.objectStore(OBJECTS_STORE).delete(objectId);
    await transactionDone(transaction);
    db.close();
  },
};
