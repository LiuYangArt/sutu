import { describe, expect, it } from 'vitest';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';
import {
  idbArtboardWorkspaceRepo,
  normalizeBoardForWorkspace,
  WorkspaceWriterConflictError,
  type WorkspaceSyncRecord,
} from './artboardWorkspaceRepo';

function createSnapshot(overrides?: Partial<ProjectDataV2>): ProjectDataV2 {
  return {
    width: 640,
    height: 360,
    dpi: 72,
    layers: [
      {
        id: 'layer-1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: [1, 2, 3, 4],
      },
    ],
    thumbnailPngBytes: [9, 9, 9],
    ...overrides,
  };
}

function createRuntimeBoardState(): ArtboardRuntimeBoardState {
  const item1: ArtboardRuntimeBoardState['board']['items'][number] = {
    id: 'item-1',
    kind: 'canvas',
    name: 'Canvas 1',
    source: {
      ownership: 'managed',
      runtime: 'desktop-file',
      format: 'ora',
    },
    documentSize: { width: 640, height: 360, dpi: 72 },
    transform: { x: 10, y: 20, scale: 1 },
    preview: {
      cacheKey: 'preview-1',
      width: 640,
      height: 360,
      updatedAtMs: 1,
      sourceVersion: null,
    },
  };
  const item2: ArtboardRuntimeBoardState['board']['items'][number] = {
    ...item1,
    id: 'item-2',
    name: 'Canvas 2',
    preview: {
      ...item1.preview,
      cacheKey: 'preview-2',
    },
  };

  return {
    board: {
      version: 1,
      boardId: 'board-runtime-1',
      title: 'Runtime Board',
      viewport: { scale: 1, offsetX: 0, offsetY: 0 },
      storageKind: 'desktop-file',
      items: [item1, item2],
      lastOpenedItemId: 'item-1',
      snapEnabled: true,
      gridEnabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    boardPath: null,
    isBoardTempPath: false,
    previews: {
      'item-1': { itemId: 'item-1', dataUrl: 'data:image/png;base64,AAA=' },
      'item-2': { itemId: 'item-2', dataUrl: 'data:image/png;base64,BBB=' },
    },
    managedSnapshots: {
      'item-1': createSnapshot(),
      'item-2': createSnapshot({ width: 800 }),
    },
    sutuSession: null,
  };
}

const SYNC: WorkspaceSyncRecord = {
  boardVersion: 3,
  boardPersistedSutu: 0,
  sutuPath: null,
  items: { 'item-1': { version: 1, persistedSutu: 0 }, 'item-2': { version: 2, persistedSutu: 0 } },
};

async function commitInitialBoard() {
  const runtime = createRuntimeBoardState();
  const board = normalizeBoardForWorkspace(runtime.board);
  const objectIds = board.items.map((item) => item.source.webObjectId ?? '');
  const result = await idbArtboardWorkspaceRepo.commitBoard({
    board,
    expectedWriterRevision: 0,
    sync: SYNC,
    putObjects: board.items.map((item, index) => ({
      objectId: objectIds[index] ?? '',
      project: runtime.managedSnapshots[item.id] ?? createSnapshot(),
    })),
    deleteObjectIds: [],
  });
  return { board, objectIds, writerRevision: result.writerRevision };
}

describe('artboardWorkspaceRepo', () => {
  it('commits a board with its canvases and sync versions and reads it back', async () => {
    const { board, writerRevision } = await commitInitialBoard();
    expect(writerRevision).toBe(1);

    const loaded = await idbArtboardWorkspaceRepo.loadWorkspaceBoard(board.boardId);
    expect(loaded.writerRevision).toBe(1);
    expect(loaded.sync).toEqual(SYNC);
    expect(loaded.runtimeBoard.board.storageKind).toBe('web-managed');
    expect(loaded.runtimeBoard.board.items.map((item) => item.source.webObjectId)).toEqual(
      board.items.map((item) => item.source.webObjectId)
    );
    expect(loaded.runtimeBoard.managedSnapshots['item-2']?.width).toBe(800);
  });

  it('writes the board record and object deletions in the same transaction', async () => {
    const { board, objectIds, writerRevision } = await commitInitialBoard();
    const [objectA, objectB] = objectIds;
    if (!objectA || !objectB) throw new Error('expected two objects');

    await idbArtboardWorkspaceRepo.commitBoard({
      board: { ...board, items: board.items.slice(0, 1) },
      expectedWriterRevision: writerRevision,
      sync: { ...SYNC, items: { 'item-1': { version: 1, persistedSutu: 0 } } },
      putObjects: [],
      deleteObjectIds: [objectB],
    });

    const loaded = await idbArtboardWorkspaceRepo.loadWorkspaceBoard(board.boardId);
    expect(loaded.runtimeBoard.board.items.map((item) => item.id)).toEqual(['item-1']);
    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectA)).not.toBeNull();
    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectB)).toBeNull();
  });

  it('rejects a commit from a writer that missed a newer revision and changes nothing', async () => {
    const { board, objectIds } = await commitInitialBoard();
    const [objectA] = objectIds;
    if (!objectA) throw new Error('expected an object');

    await expect(
      idbArtboardWorkspaceRepo.commitBoard({
        board: { ...board, title: 'Stale writer' },
        expectedWriterRevision: 0,
        sync: SYNC,
        putObjects: [{ objectId: objectA, project: createSnapshot({ width: 1 }) }],
        deleteObjectIds: [],
      })
    ).rejects.toBeInstanceOf(WorkspaceWriterConflictError);

    const loaded = await idbArtboardWorkspaceRepo.loadWorkspaceBoard(board.boardId);
    expect(loaded.runtimeBoard.board.title).toBe('Runtime Board');
    expect(loaded.writerRevision).toBe(1);
    expect((await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectA))?.width).toBe(640);
  });

  it('reports revision 0 for a board the workspace does not hold', async () => {
    expect(await idbArtboardWorkspaceRepo.readWriterRevision('board-missing')).toBe(0);
  });

  it('throws when a workspace board does not exist', async () => {
    await expect(idbArtboardWorkspaceRepo.loadWorkspaceBoard('board-missing')).rejects.toThrow(
      'Workspace board not found'
    );
  });
});
