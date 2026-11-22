import { describe, expect, it } from 'vitest';
import { buildMaterializedRuntimeBoardPatch } from '@/artboard/storeMaterialize';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

function createRuntimeBoardState(): ArtboardRuntimeBoardState {
  return {
    board: {
      version: 1,
      boardId: 'board_test',
      title: 'Board Test',
      viewport: { scale: 1, offsetX: 0, offsetY: 0 },
      storageKind: 'desktop-file',
      items: [],
      lastOpenedItemId: 'item_a',
      snapEnabled: true,
      gridEnabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    boardPath: 'C:\\boards\\board_test.sutu',
    isBoardTempPath: false,
    previews: {},
    managedSnapshots: {},
    sutuSession: null,
  };
}

function createSnapshot(layerPngBytes: number[]): ProjectDataV2 {
  return {
    width: 100,
    height: 100,
    dpi: 72,
    layers: [
      {
        id: 'layer_1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        isBackground: false,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes,
      },
    ],
    thumbnailPngBytes: [9, 9, 9],
  };
}

describe('buildMaterializedRuntimeBoardPatch', () => {
  it('resets navigation and dirty state for board browse materialization', () => {
    const patch = buildMaterializedRuntimeBoardPatch(createRuntimeBoardState());

    expect(patch.appMode).toBe('artboard-browse');
    expect(patch.canvasEntryState).toBe('idle');
    expect(patch.pendingResizeSync).toBeNull();
    expect(patch.itemSyncStatuses).toEqual({});
    expect(patch.workspaceDirtyItemIds).toEqual({});
    expect(patch.dirtyManagedItemIds).toEqual({});
    expect(patch.selectedItemId).toBe('item_a');
  });

  it('takes previews and managed snapshots from the loaded runtime board', () => {
    const runtimeBoard = createRuntimeBoardState();
    runtimeBoard.previews = {
      item_a: { itemId: 'item_a', dataUrl: 'persisted-preview' },
    };
    const snapshot = createSnapshot([5, 6, 7]);
    runtimeBoard.managedSnapshots = { item_a: snapshot };

    const patch = buildMaterializedRuntimeBoardPatch(runtimeBoard);

    expect(patch.previewUrls.item_a).toBe('persisted-preview');
    expect(patch.persistedPreviewDataUrls.item_a).toBe('persisted-preview');
    expect(patch.displayPreviewCanvases).toEqual({});
    expect(patch.managedSnapshots.item_a).toEqual(snapshot);
    expect(patch.managedSnapshots.item_a).not.toBe(snapshot);
  });
});
