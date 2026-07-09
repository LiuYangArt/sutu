import { describe, expect, it } from 'vitest';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { idbArtboardWorkspaceRepo } from './artboardWorkspaceRepo';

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

describe('artboardWorkspaceRepo', () => {
  it('persists and restores a workspace runtime board from IndexedDB', async () => {
    const saved = await idbArtboardWorkspaceRepo.saveRuntimeBoard(createRuntimeBoardState());
    const restored = await idbArtboardWorkspaceRepo.loadRuntimeBoard(saved.board.boardId);

    expect(saved.board.storageKind).toBe('web-managed');
    expect(saved.board.items[0]?.source.runtime).toBe('web-managed');
    expect(saved.board.items[0]?.source.webObjectId).toBeTruthy();
    expect(restored.board.storageKind).toBe('web-managed');
    expect(restored.managedSnapshots['item-1']).toEqual(createSnapshot());
    expect(restored.previews['item-1']?.dataUrl.startsWith('data:image/png')).toBe(true);
  });

  it('can read and delete a managed object snapshot independently', async () => {
    const saved = await idbArtboardWorkspaceRepo.saveRuntimeBoard(createRuntimeBoardState());
    const objectId = saved.board.items[0]?.source.webObjectId;
    if (!objectId) {
      throw new Error('expected saved object id');
    }

    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectId)).toEqual(
      createSnapshot()
    );

    await idbArtboardWorkspaceRepo.deleteManagedObject(objectId);

    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectId)).toBeNull();
  });

  it('persists only the requested managed snapshot subset without deleting existing objects', async () => {
    const saved = await idbArtboardWorkspaceRepo.saveRuntimeBoard(createRuntimeBoardState());
    const item1ObjectId = saved.board.items[0]?.source.webObjectId;
    const item2ObjectId = saved.board.items[1]?.source.webObjectId;
    if (!item1ObjectId || !item2ObjectId) {
      throw new Error('expected saved object ids');
    }

    const nextRuntimeBoard: ArtboardRuntimeBoardState = {
      ...saved,
      managedSnapshots: {
        'item-1': createSnapshot({ width: 700 }),
        'item-2': createSnapshot({ width: 900 }),
      },
    };
    const returned = await idbArtboardWorkspaceRepo.saveRuntimeBoard(nextRuntimeBoard, {
      managedSnapshotItemIdsToPersist: ['item-1'],
    });

    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(item1ObjectId)).toEqual(
      createSnapshot({ width: 700 })
    );
    expect(await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(item2ObjectId)).toEqual(
      createSnapshot({ width: 800 })
    );
    expect(returned.managedSnapshots['item-1']).toEqual(createSnapshot({ width: 700 }));
    expect(returned.managedSnapshots['item-2']).toEqual(createSnapshot({ width: 900 }));
    expect(returned.previews).toBe(nextRuntimeBoard.previews);
  });

  it('throws when a workspace board does not exist', async () => {
    await expect(idbArtboardWorkspaceRepo.loadRuntimeBoard('missing-board')).rejects.toThrow(
      'Workspace board not found'
    );
  });
});
