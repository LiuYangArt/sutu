import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';
import type { SutuBoardSaveRequestPayload } from '@/artboard/sutuSavePayload';

function decodeBase64(value: string): number[] {
  const binary = atob(value);
  return Array.from(binary, (char) => char.charCodeAt(0));
}

const sutuBoards = new Map<string, MockSutuBoardRecord>();
const sutuCheckpointSaves: Array<{ path: string; reason: string; keepCount?: number }> = [];

interface MockSutuBoardRecord {
  board: ArtboardRuntimeBoardState['board'];
  previews: Record<string, { mimeType: string; bytes: number[] }>;
  managedSnapshots: Record<string, ProjectDataV2>;
  dirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
  session?: { sessionId: string | null } | null;
}

type SaveSutuBoardRequest = SutuBoardSaveRequestPayload;

type SaveSutuCheckpointRequest = {
  path: string;
  reason: string;
  keepCount?: number;
};

type MockInvokePayload = {
  request?: SaveSutuBoardRequest | SaveSutuCheckpointRequest;
  path?: string;
  itemId?: string;
  includeManagedSnapshots?: boolean;
  acquireSession?: boolean;
};

function isSaveSutuBoardRequest(
  request: MockInvokePayload['request']
): request is SaveSutuBoardRequest {
  return request !== undefined && 'board' in request;
}

function isSaveSutuCheckpointRequest(
  request: MockInvokePayload['request']
): request is SaveSutuCheckpointRequest {
  return request !== undefined && 'reason' in request;
}

vi.mock('@/platform/adapter', () => ({
  appConfigDir: vi.fn(async () => 'C:\\Users\\tester\\AppData\\Roaming\\com.sutu'),
  getRuntimeAdapterKind: vi.fn(() => 'tauri'),
  invoke: vi.fn(async (command: string, payload?: MockInvokePayload) => {
    if (command === 'save_sutu_board') {
      const request = payload?.request;
      if (!isSaveSutuBoardRequest(request)) {
        throw new Error('Missing save_sutu_board request');
      }
      sutuBoards.set(request.path, {
        board: structuredClone(request.board),
        previews: Object.fromEntries(
          Object.entries(request.previews ?? {}).map(([itemId, preview]) => [
            itemId,
            {
              mimeType: preview.mimeType,
              bytes:
                preview.bytes ?? (preview.bytesBase64 ? decodeBase64(preview.bytesBase64) : []),
            },
          ])
        ),
        managedSnapshots: structuredClone(request.managedSnapshots ?? {}),
        dirtyTilesByItem: structuredClone(request.dirtyTilesByItem ?? {}),
      });
      return { path: request.path, updatedAtMs: 1, session: null };
    }
    if (command === 'save_sutu_checkpoint') {
      const request = payload?.request;
      if (!isSaveSutuCheckpointRequest(request)) {
        throw new Error('Missing save_sutu_checkpoint request');
      }
      sutuCheckpointSaves.push(structuredClone(request));
      return { checkpointId: `checkpoint_${sutuCheckpointSaves.length}` };
    }
    if (command === 'load_sutu_board') {
      const boardPath = payload?.path;
      const record = boardPath ? sutuBoards.get(boardPath) : undefined;
      if (!boardPath || !record) {
        throw new Error(`Missing sutu board: ${boardPath ?? 'unknown'}`);
      }
      return {
        board: structuredClone(record.board),
        previews: structuredClone(record.previews),
        managedSnapshots: payload?.includeManagedSnapshots
          ? structuredClone(record.managedSnapshots)
          : {},
        session: payload?.acquireSession ? { sessionId: 'session_test' } : null,
      };
    }
    if (command === 'load_sutu_canvas_snapshot') {
      const boardPath = payload?.path;
      const itemId = payload?.itemId;
      const record = boardPath ? sutuBoards.get(boardPath) : undefined;
      return structuredClone((boardPath && itemId && record?.managedSnapshots[itemId]) ?? null);
    }
    if (command === 'load_sutu_canvas_snapshot_transport') {
      const boardPath = payload?.path;
      const itemId = payload?.itemId;
      const record = boardPath ? sutuBoards.get(boardPath) : undefined;
      const snapshot = boardPath && itemId ? record?.managedSnapshots[itemId] : undefined;
      if (!snapshot) {
        return null;
      }
      return {
        projectShell: {
          ...structuredClone(snapshot),
          layers: snapshot.layers.map((layer) => ({
            ...structuredClone(layer),
            layerPngBytes: undefined,
          })),
        },
        rasterLayers: snapshot.layers.map((layer) => ({
          id: layer.id,
          rgbaBytes: [1, 2, 3, 4],
          rgbaWidth: 1,
          rgbaHeight: 1,
          rgbaCodec: 'raw_rgba',
          offsetX: layer.offsetX ?? 0,
          offsetY: layer.offsetY ?? 0,
        })),
      };
    }
    throw new Error(`Unexpected invoke command: ${command}`);
  }),
  join: vi.fn(async (...parts: string[]) => parts.join('\\\\')),
  mkdir: vi.fn(async () => {}),
}));

vi.mock('@/artboard/projectBridge', () => ({
  cloneProjectSnapshot: vi.fn((snapshot: ProjectDataV2) => structuredClone(snapshot)),
}));

import {
  hydrateDesktopBoardPreviews,
  loadDesktopBoardRuntime,
  loadDesktopBoardRuntimeShell,
  loadManagedSnapshotFromSutuBoard,
  loadManagedSnapshotTransportFromSutuBoard,
  loadPersistedArtboardSession,
  persistRecentBoardReference,
  saveDesktopBoardRuntime,
} from '@/artboard/persistence';

function createSnapshot(overrides?: Partial<ProjectDataV2>): ProjectDataV2 {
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
    ...overrides,
  };
}

const PERSISTED_BOARD_PATH = 'C:\\boards\\board_test.sutu';
function createRuntimeBoardState(): ArtboardRuntimeBoardState {
  return {
    board: {
      version: 1,
      boardId: 'board_test',
      title: 'Board Test',
      viewport: {
        scale: 1,
        offsetX: 0,
        offsetY: 0,
      },
      storageKind: 'desktop-file',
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
            width: 640,
            height: 360,
            dpi: 72,
          },
          transform: {
            x: 30,
            y: 40,
            scale: 1,
          },
          preview: {
            cacheKey: 'preview_b',
            width: 640,
            height: 360,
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
    },
    boardPath: PERSISTED_BOARD_PATH,
    isBoardTempPath: false,
    previews: {
      item_a: { itemId: 'item_a', dataUrl: 'data:image/png;base64,AAA=' },
      item_b: { itemId: 'item_b', dataUrl: 'data:image/png;base64,BBB=' },
    },
    managedSnapshots: {
      item_a: createSnapshot({ width: 640 }),
      item_b: createSnapshot({ width: 800 }),
    },
    sutuSession: null,
  };
}

describe('artboard desktop persistence', () => {
  beforeEach(() => {
    sutuBoards.clear();
    sutuCheckpointSaves.length = 0;
    window.localStorage.clear();
  });

  it('saves sutu boards without sidecar files and clears managed source paths', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const savedBoard = sutuBoards.get(targetPath);
    expect(savedBoard).toBeDefined();
    expect(savedBoard?.board.managedCanvasRoot).toBeUndefined();
    expect(savedBoard?.board.previewRoot).toBeUndefined();
    expect(
      savedBoard?.board.items.every(
        (item) => item.source.ownership !== 'managed' || item.source.path === undefined
      )
    ).toBe(true);
  });

  it('rejects legacy sutuboard save targets', async () => {
    await expect(
      saveDesktopBoardRuntime(createRuntimeBoardState(), 'C:\\boards\\board_test.sutuboard', false)
    ).rejects.toThrow('Legacy .sutuboard format is no longer supported');
  });

  it('saves sutu checkpoints after board save when requested', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'dirty',
      previewWriteMode: 'none',
      checkpointReason: 'manual-save-sync',
      keepCheckpointCount: 5,
    });

    expect(sutuCheckpointSaves).toEqual([
      {
        path: targetPath,
        reason: 'manual-save-sync',
        keepCount: 5,
      },
    ]);
  });

  it('saves sutu autosave checkpoints after board save when requested', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'none',
      previewWriteMode: 'none',
      checkpointReason: 'autosave',
      keepCheckpointCount: 5,
    });

    expect(sutuCheckpointSaves).toEqual([
      {
        path: targetPath,
        reason: 'autosave',
        keepCount: 5,
      },
    ]);
  });

  it('forwards dirty tile manifests into sutu save requests', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'dirty',
      previewWriteMode: 'none',
      dirtyItemIds: ['item_a'],
      dirtyTilesByItem: {
        item_a: {
          layer_a: [
            { x: 1, y: 2 },
            { x: 3, y: 4 },
          ],
        },
      },
    });

    expect(sutuBoards.get(targetPath)?.dirtyTilesByItem).toEqual({
      item_a: {
        layer_a: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
      },
    });
  });

  it('loads desktop boards in lightweight mode by default', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const runtimeBoard = await loadDesktopBoardRuntime(targetPath);

    expect(runtimeBoard.previews.item_a?.dataUrl).toBe('data:image/png;base64,AAA=');
    expect(runtimeBoard.managedSnapshots).toEqual({});
  });

  it('loads sutu board shell with embedded previews but without eager managed snapshots', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const runtimeBoard = await loadDesktopBoardRuntimeShell(targetPath);

    expect(runtimeBoard.previews.item_a?.dataUrl).toBe('data:image/png;base64,AAA=');
    expect(runtimeBoard.managedSnapshots).toEqual({});
    expect(
      runtimeBoard.board.items.every(
        (item) => item.source.ownership !== 'managed' || item.source.path === undefined
      )
    ).toBe(true);
  });

  it('hydrates managed snapshots when explicitly requested', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const runtimeBoard = await loadDesktopBoardRuntime(targetPath, {
      hydrateManagedSnapshots: true,
    });

    expect(runtimeBoard.managedSnapshots.item_b?.width).toBe(800);
  });

  it('hydrates desktop previews from sutu payloads', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const previews = await hydrateDesktopBoardPreviews(targetPath, createRuntimeBoardState().board);

    expect(previews.item_b?.dataUrl).toBe('data:image/png;base64,BBA=');
  });

  it('rejects legacy sutuboard load targets', async () => {
    await expect(loadDesktopBoardRuntimeShell('C:\\boards\\board_test.sutuboard')).rejects.toThrow(
      'Legacy .sutuboard format is no longer supported'
    );
  });

  it('loads sutu managed snapshots on demand from the current head', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const snapshot = await loadManagedSnapshotFromSutuBoard(targetPath, 'item_b');

    expect(snapshot?.width).toBe(800);
    expect(snapshot?.height).toBe(360);
  });

  it('loads sutu snapshot transport with shell metadata and raster layers', async () => {
    const targetPath = PERSISTED_BOARD_PATH;

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const transport = await loadManagedSnapshotTransportFromSutuBoard(targetPath, 'item_b');

    expect(transport?.projectShell.width).toBe(800);
    expect(transport?.projectShell.layers[0]?.layerPngBytes).toBeUndefined();
    expect(transport?.rasterLayers[0]).toEqual(
      expect.objectContaining({
        id: 'layer_a',
        rgbaWidth: 1,
        rgbaHeight: 1,
        rgbaCodec: 'raw_rgba',
      })
    );
  });

  it('clears persisted artboard startup target when no board is active', async () => {
    await persistRecentBoardReference({
      runtime: 'tauri',
      boardPath: PERSISTED_BOARD_PATH,
      boardId: 'board_test',
      linkedSession: null,
    });

    expect(loadPersistedArtboardSession()).toMatchObject({
      recentBoardId: 'board_test',
      recentDesktopBoardPath: PERSISTED_BOARD_PATH,
      recentWebBoardId: 'board_test',
    });

    await persistRecentBoardReference({
      runtime: 'tauri',
      boardPath: null,
      boardId: null,
      linkedSession: null,
    });

    expect(loadPersistedArtboardSession()).toMatchObject({
      recentBoardId: null,
      recentDesktopBoardPath: null,
      recentWebBoardId: null,
      linkedSession: null,
    });
  });
});
