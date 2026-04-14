import { describe, expect, it } from 'vitest';
import { buildMaterializedRuntimeBoardPatch } from '@/artboard/storeMaterialize';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';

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
    boardPath: 'C:\\boards\\board_test.sutuboard',
    isBoardTempPath: false,
    previews: {},
    managedSnapshots: {},
    sutuSession: null,
  };
}

describe('buildMaterializedRuntimeBoardPatch', () => {
  it('resets navigation state for board browse materialization', () => {
    const patch = buildMaterializedRuntimeBoardPatch(createRuntimeBoardState(), {
      linkedSession: null,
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
      returnCommitError: 'boom',
      sutuSession: null,
    });

    expect(patch.appMode).toBe('artboard-browse');
    expect(patch.canvasEntryState).toBe('idle');
    expect(patch.returnCommitState).toBe('idle');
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
          boardPath: 'C:\\boards\\board_test.sutuboard',
          itemId: 'item_a',
          viewport: { scale: 1, offsetX: 0, offsetY: 0 },
          selectedItemId: 'item_a',
          storageKind: 'desktop-file',
          sourcePath: 'C:\\boards\\item_a.ora',
          sourceWebObjectId: null,
          sourceFormat: 'ora',
          isBoardTempPath: false,
        },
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
        returnCommitError: null,
        sutuSession: null,
      },
      { preserveNavigationState: true }
    );

    expect(patch.appMode).toBeUndefined();
    expect(patch.canvasEntryState).toBe('hydrating-layers');
    expect(patch.canvasHydrationSessionId).toBe('session_a');
    expect(patch.pendingResizeSync).toEqual(resizeSync);
    expect(patch.itemSyncStatuses).toEqual({
      item_a: { state: 'retrying', error: null, updatedAtMs: 1 },
    });
  });
});
