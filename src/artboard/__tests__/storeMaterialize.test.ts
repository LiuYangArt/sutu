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
  it('resets navigation state for board browse materialization', () => {
    const patch = buildMaterializedRuntimeBoardPatch(createRuntimeBoardState(), {
      linkedSession: null,
      selectedItemId: 'item_a',
      previewUrls: {},
      persistedPreviewDataUrls: {},
      displayPreviewCanvases: {},
      managedSnapshots: {},
      canvasProjectDataCache: {},
      pendingDirtyTilesByItem: {},
      itemSyncStatuses: {
        item_a: { state: 'retrying', error: 'boom', updatedAtMs: 1 },
      },
      pendingResizeSync: {
        itemId: 'item_a',
        previousWidth: 100,
        previousHeight: 100,
        nextWidth: 120,
        nextHeight: 120,
        anchor: 'center',
      },
      canvasEntryState: 'hydrating-layers',
      canvasHydrationSessionId: 'session_a',
      canvasHydrationError: 'error',
      returnCommitState: 'writing-project',
      returnCommitItemId: 'item_a',
      returnCommitSessionId: 'return_commit_a',
      returnCommitError: 'boom',
      sutuSession: null,
    });

    expect(patch.appMode).toBe('artboard-browse');
    expect(patch.canvasEntryState).toBe('idle');
    expect(patch.returnCommitState).toBe('idle');
    expect(patch.returnCommitSessionId).toBeNull();
    expect(patch.pendingResizeSync).toBeNull();
    expect(patch.itemSyncStatuses).toEqual({});
  });

  it('preserves canvas navigation state during in-session saves', () => {
    const resizeSync = {
      itemId: 'item_a',
      previousWidth: 100,
      previousHeight: 100,
      nextWidth: 120,
      nextHeight: 120,
      anchor: 'center' as const,
    };
    const patch = buildMaterializedRuntimeBoardPatch(
      createRuntimeBoardState(),
      {
        linkedSession: {
          boardId: 'board_test',
          boardPath: 'C:\\boards\\board_test.sutu',
          itemId: 'item_a',
          viewport: { scale: 1, offsetX: 0, offsetY: 0 },
          selectedItemId: 'item_a',
          storageKind: 'desktop-file',
          sourcePath: 'C:\\boards\\item_a.ora',
          sourceWebObjectId: null,
          sourceFormat: 'ora',
          isBoardTempPath: false,
        },
        selectedItemId: 'item_a',
        previewUrls: {},
        persistedPreviewDataUrls: {},
        displayPreviewCanvases: {},
        managedSnapshots: {},
        canvasProjectDataCache: {},
        pendingDirtyTilesByItem: {},
        itemSyncStatuses: {
          item_a: { state: 'retrying', error: null, updatedAtMs: 1 },
        },
        pendingResizeSync: resizeSync,
        canvasEntryState: 'hydrating-layers',
        canvasHydrationSessionId: 'session_a',
        canvasHydrationError: null,
        returnCommitState: 'idle',
        returnCommitItemId: null,
        returnCommitSessionId: 'return_commit_a',
        returnCommitError: null,
        sutuSession: null,
      },
      { preserveNavigationState: true }
    );

    expect(patch.appMode).toBeUndefined();
    expect(patch.canvasEntryState).toBe('hydrating-layers');
    expect(patch.canvasHydrationSessionId).toBe('session_a');
    expect(patch.returnCommitSessionId).toBe('return_commit_a');
    expect(patch.pendingResizeSync).toEqual(resizeSync);
    expect(patch.itemSyncStatuses).toEqual({
      item_a: { state: 'retrying', error: null, updatedAtMs: 1 },
    });
  });

  it('preserves the live artboard selection during in-session saves', () => {
    const runtimeBoard = createRuntimeBoardState();
    runtimeBoard.board.lastOpenedItemId = 'item_a';

    const patch = buildMaterializedRuntimeBoardPatch(
      runtimeBoard,
      {
        linkedSession: null,
        selectedItemId: 'item_b',
        previewUrls: {},
        persistedPreviewDataUrls: {},
        displayPreviewCanvases: {},
        managedSnapshots: {},
        canvasProjectDataCache: {},
        pendingDirtyTilesByItem: {},
        itemSyncStatuses: {},
        pendingResizeSync: null,
        canvasEntryState: 'idle',
        canvasHydrationSessionId: null,
        canvasHydrationError: null,
        returnCommitState: 'saving-board',
        returnCommitItemId: 'item_a',
        returnCommitSessionId: 'return_commit_a',
        returnCommitError: null,
        sutuSession: null,
      },
      { preserveNavigationState: true }
    );

    expect(patch.selectedItemId).toBe('item_b');
    expect(patch.currentBoard.lastOpenedItemId).toBe('item_b');
  });
  it('preserves live preview and managed snapshot state during in-session saves', () => {
    const runtimeBoard = createRuntimeBoardState();
    runtimeBoard.previews = {
      item_a: { itemId: 'item_a', dataUrl: 'persisted-preview' },
    };
    runtimeBoard.managedSnapshots = {};
    const liveSnapshot = createSnapshot([5, 6, 7]);

    const patch = buildMaterializedRuntimeBoardPatch(
      runtimeBoard,
      {
        linkedSession: {
          boardId: 'board_test',
          boardPath: 'C:\\boards\\board_test.sutu',
          itemId: 'item_a',
          viewport: { scale: 1, offsetX: 0, offsetY: 0 },
          selectedItemId: 'item_a',
          storageKind: 'desktop-file',
          sourcePath: 'C:\\boards\\item_a.ora',
          sourceWebObjectId: null,
          sourceFormat: 'ora',
          isBoardTempPath: false,
        },
        selectedItemId: 'item_a',
        previewUrls: {
          item_a: 'live-preview',
        },
        persistedPreviewDataUrls: {
          item_a: 'persisted-preview-live-state',
        },
        displayPreviewCanvases: {
          item_a: document.createElement('canvas'),
        },
        managedSnapshots: {
          item_a: liveSnapshot,
        },
        canvasProjectDataCache: {},
        pendingDirtyTilesByItem: {},
        itemSyncStatuses: {},
        pendingResizeSync: null,
        canvasEntryState: 'ready',
        canvasHydrationSessionId: 'session_live',
        canvasHydrationError: null,
        returnCommitState: 'idle',
        returnCommitItemId: null,
        returnCommitSessionId: null,
        returnCommitError: null,
        sutuSession: null,
      },
      { preserveNavigationState: true }
    );

    expect(patch.previewUrls.item_a).toBe('live-preview');
    expect(patch.persistedPreviewDataUrls.item_a).toBe('persisted-preview-live-state');
    expect(patch.displayPreviewCanvases.item_a).toBeInstanceOf(HTMLCanvasElement);
    expect(patch.managedSnapshots.item_a).toEqual(liveSnapshot);
    expect(patch.canvasEntryState).toBe('ready');
  });
});
