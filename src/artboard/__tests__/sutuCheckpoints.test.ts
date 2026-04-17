import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type { ArtboardDocumentV1, ArtboardSutuSessionState } from '@/artboard/types';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@/platform/adapter', () => ({
  invoke: invokeMock,
}));

import {
  listSutuCheckpoints,
  loadSutuCheckpointRuntime,
  saveSutuCheckpoint,
} from '@/artboard/sutuCheckpoints';

function createSnapshot(): ProjectDataV2 {
  return {
    width: 640,
    height: 360,
    dpi: 72,
    layers: [
      {
        id: 'layer_a',
        name: 'Layer A',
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
  };
}

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board_test',
    title: 'Checkpoint Board',
    viewport: {
      scale: 1,
      offsetX: 0,
      offsetY: 0,
    },
    storageKind: 'web-managed',
    managedCanvasRoot: 'stale/root',
    previewRoot: 'stale/previews',
    items: [
      {
        id: 'item_a',
        kind: 'canvas',
        name: 'Canvas A',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          format: 'ora',
        },
        documentSize: {
          width: 640,
          height: 360,
          dpi: 72,
        },
        transform: {
          x: 10,
          y: 20,
          scale: 1,
        },
        preview: {
          cacheKey: 'preview_a',
          width: 640,
          height: 360,
          updatedAtMs: 1,
          sourceVersion: null,
        },
      },
      {
        id: 'item_b',
        kind: 'canvas',
        name: 'Canvas B',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          format: 'ora',
        },
        documentSize: {
          width: 320,
          height: 180,
          dpi: 72,
        },
        transform: {
          x: 30,
          y: 40,
          scale: 1,
        },
        preview: {
          cacheKey: 'preview_b',
          width: 320,
          height: 180,
          updatedAtMs: 1,
          sourceVersion: null,
        },
      },
    ],
    lastOpenedItemId: 'item_a',
    snapEnabled: true,
    gridEnabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function createSession(): ArtboardSutuSessionState {
  return {
    sessionId: 'session_active',
    accessMode: 'read-write',
    conflictSessionIds: [],
    crashedSessionIds: [],
    hasRecoveryCandidate: false,
    activeCommitId: 'commit_active',
    recoveryCommitId: null,
    heartbeatIntervalMs: 5000,
    staleTimeoutMs: 20000,
  };
}

describe('sutu checkpoints', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('forwards checkpoint save requests to tauri', async () => {
    invokeMock.mockResolvedValue({ checkpointId: 'checkpoint_1' });

    const result = await saveSutuCheckpoint('C:\\boards\\board.sutu', 'autosave', 4);

    expect(result).toEqual({ checkpointId: 'checkpoint_1' });
    expect(invokeMock).toHaveBeenCalledWith('save_sutu_checkpoint', {
      request: {
        path: 'C:\\boards\\board.sutu',
        reason: 'autosave',
        keepCount: 4,
      },
    });
  });

  it('lists checkpoints from tauri', async () => {
    const checkpoints = [
      {
        checkpointId: 'checkpoint_1',
        reason: 'manual-save-sync',
        createdAtMs: 100,
        sourceFilePath: 'C:\\boards\\board.sutu',
        isActiveHead: true,
        isLastManualSyncHead: true,
      },
    ];
    invokeMock.mockResolvedValue(checkpoints);

    const result = await listSutuCheckpoints('C:\\boards\\board.sutu');

    expect(result).toEqual(checkpoints);
    expect(invokeMock).toHaveBeenCalledWith('list_sutu_checkpoints', {
      path: 'C:\\boards\\board.sutu',
    });
  });

  it('loads checkpoint runtime with previews, snapshots, and current session', async () => {
    const session = createSession();
    const snapshot = createSnapshot();
    invokeMock.mockResolvedValue({
      board: createBoard(),
      previews: {
        item_a: {
          mimeType: 'image/png',
          bytes: [1, 2, 3],
        },
      },
      managedSnapshots: {
        item_a: snapshot,
      },
      session: null,
    });

    const runtimeBoard = await loadSutuCheckpointRuntime({
      boardPath: 'C:\\boards\\board.sutu',
      checkpointId: 'checkpoint_1',
      session,
      isBoardTempPath: true,
    });

    expect(invokeMock).toHaveBeenCalledWith('load_sutu_checkpoint', {
      path: 'C:\\boards\\board.sutu',
      checkpointId: 'checkpoint_1',
    });
    expect(runtimeBoard).not.toBeNull();
    expect(runtimeBoard?.board.storageKind).toBe('desktop-file');
    expect(runtimeBoard?.board.managedCanvasRoot).toBeUndefined();
    expect(runtimeBoard?.board.previewRoot).toBeUndefined();
    expect(runtimeBoard?.boardPath).toBe('C:\\boards\\board.sutu');
    expect(runtimeBoard?.isBoardTempPath).toBe(true);
    expect(runtimeBoard?.sutuSession).toBe(session);
    expect(runtimeBoard?.previews.item_a?.dataUrl).toBe('data:image/png;base64,AQID');
    expect(runtimeBoard?.previews.item_b?.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(
      true
    );
    expect(runtimeBoard?.managedSnapshots.item_a).not.toBe(snapshot);
    expect(runtimeBoard?.managedSnapshots.item_a?.layers[0]?.layerPngBytes).toEqual([1, 2, 3, 4]);
  });

  it('returns null when checkpoint is missing', async () => {
    invokeMock.mockResolvedValue(null);

    const runtimeBoard = await loadSutuCheckpointRuntime({
      boardPath: 'C:\\boards\\board.sutu',
      checkpointId: 'missing',
      session: createSession(),
      isBoardTempPath: false,
    });

    expect(runtimeBoard).toBeNull();
  });
});
