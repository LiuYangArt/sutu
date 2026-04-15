import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';

function decodeBase64(value: string): number[] {
  const binary = atob(value);
  return Array.from(binary, (char) => char.charCodeAt(0));
}

const textFiles = new Map<string, string>();
const savedSnapshots: Array<{ targetPath: string; projectData: ProjectDataV2 }> = [];
const desktopSnapshots = new Map<string, ProjectDataV2>();
const sutuBoards = new Map<string, MockSutuBoardRecord>();
const sutuCheckpointSaves: Array<{ path: string; reason: string; keepCount?: number }> = [];

interface MockSutuBoardRecord {
  board: ArtboardRuntimeBoardState['board'];
  previews: Record<string, { mimeType: string; bytes: number[] }>;
  managedSnapshots: Record<string, ProjectDataV2>;
  dirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
  session?: { sessionId: string | null } | null;
}

vi.mock('@/platform/adapter', () => ({
  appConfigDir: vi.fn(async () => 'C:\\Users\\tester\\AppData\\Roaming\\com.sutu'),
  exists: vi.fn(async (path: string) => textFiles.has(path)),
  getRuntimeAdapterKind: vi.fn(() => 'tauri'),
  invoke: vi.fn(
    async (
      command: string,
      payload?: {
        request?: {
          path: string;
          board: ArtboardRuntimeBoardState['board'];
          previews: Record<
            string,
            { mimeType: string; bytes?: number[]; bytesBase64?: string; byteLength?: number }
          >;
          managedSnapshots: Record<string, ProjectDataV2>;
          dirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
          sessionId?: string | null;
        };
        path?: string;
        includeManagedSnapshots?: boolean;
        acquireSession?: boolean;
      }
    ) => {
      if (command === 'save_sutu_board') {
        const request = payload?.request;
        if (!request) {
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
          managedSnapshots: structuredClone(request.managedSnapshots),
          dirtyTilesByItem: structuredClone(request.dirtyTilesByItem),
        });
        return { path: request.path, updatedAtMs: 1, session: null };
      }
      if (command === 'save_sutu_checkpoint') {
        const request = payload?.request as
          | { path: string; reason: string; keepCount?: number }
          | undefined;
        if (!request) {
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
        const itemId = (payload as { itemId?: string } | undefined)?.itemId;
        const record = boardPath ? sutuBoards.get(boardPath) : undefined;
        return structuredClone((boardPath && itemId && record?.managedSnapshots[itemId]) ?? null);
      }
      if (command === 'load_sutu_canvas_snapshot_transport') {
        const boardPath = payload?.path;
        const itemId = (payload as { itemId?: string } | undefined)?.itemId;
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
    }
  ),
  join: vi.fn(async (...parts: string[]) => parts.join('\\')),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async (path: string) => {
    const value = textFiles.get(path);
    if (value === undefined) {
      throw new Error(`Missing file: ${path}`);
    }
    return value;
  }),
  writeTextFile: vi.fn(async (path: string, contents: string) => {
    textFiles.set(path, contents);
  }),
}));

vi.mock('@/artboard/projectBridge', () => ({
  cloneProjectSnapshot: vi.fn((snapshot: ProjectDataV2) => structuredClone(snapshot)),
  loadProjectSnapshotFromDesktopPath: vi.fn(async (path: string) => {
    const snapshot = desktopSnapshots.get(path);
    if (!snapshot) {
      throw new Error(`Missing snapshot: ${path}`);
    }
    return structuredClone(snapshot);
  }),
  saveProjectSnapshotToTarget: vi.fn(
    async (args: { targetPath: string; projectData: ProjectDataV2 }) => {
      savedSnapshots.push({
        targetPath: args.targetPath,
        projectData: structuredClone(args.projectData),
      });
      desktopSnapshots.set(args.targetPath, structuredClone(args.projectData));
    }
  ),
}));

import {
  computeDesktopBoardPathLayout,
  hydrateDesktopBoardPreviews,
  loadDesktopBoardRuntime,
  loadDesktopBoardRuntimeShell,
  loadManagedSnapshotFromSutuBoard,
  loadManagedSnapshotTransportFromSutuBoard,
  saveDesktopBoardRuntime,
} from '@/artboard/persistence';

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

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
    boardPath: 'C:\\boards\\board_test.sutuboard',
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
    textFiles.clear();
    savedSnapshots.length = 0;
    desktopSnapshots.clear();
    sutuBoards.clear();
    sutuCheckpointSaves.length = 0;
  });

  it('skips managed canvas rewrites during metadata-only save', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'none',
      previewWriteMode: 'none',
    });

    expect(savedSnapshots).toHaveLength(0);
    expect(textFiles.has(targetPath)).toBe(true);
    expect(textFiles.has(`${normalizePath(layout.previewDir)}/item_a.txt`)).toBe(false);
  });

  it('writes only dirty managed canvases and previews when requested', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'dirty',
      previewWriteMode: 'dirty',
      dirtyItemIds: ['item_b'],
      dirtyPreviewItemIds: ['item_b'],
    });

    expect(savedSnapshots).toHaveLength(1);
    expect(normalizePath(savedSnapshots[0]?.targetPath ?? '')).toBe(
      `${normalizePath(layout.managedCanvasDir)}/item_b.ora`
    );
    expect(textFiles.get(`${normalizePath(layout.previewDir)}/item_b.txt`)).toBe(
      'data:image/png;base64,BBB='
    );
    expect(textFiles.has(`${normalizePath(layout.previewDir)}/item_a.txt`)).toBe(false);
  });

  it('saves sutu boards without sidecar files and clears managed source paths', async () => {
    const targetPath = 'C:\\boards\\board_test.sutu';

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const savedBoard = sutuBoards.get(targetPath);
    expect(savedBoard).toBeDefined();
    expect(savedSnapshots).toHaveLength(0);
    expect(textFiles.size).toBe(0);
    expect(savedBoard?.board.managedCanvasRoot).toBeUndefined();
    expect(savedBoard?.board.previewRoot).toBeUndefined();
    expect(
      savedBoard?.board.items.every(
        (item) => item.source.ownership !== 'managed' || item.source.path === undefined
      )
    ).toBe(true);
  });
  it('saves sutu checkpoints after board save when requested', async () => {
    const targetPath = 'C:\\boards\\board_test.sutu';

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
    const targetPath = 'C:\\boards\\board_test.sutu';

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
    const targetPath = 'C:\\boards\\board_test.sutu';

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

  it('loads sutu board shell with embedded previews but without eager managed snapshots', async () => {
    const targetPath = 'C:\\boards\\board_test.sutu';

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

  it('loads sutu managed snapshots on demand from the current head', async () => {
    const targetPath = 'C:\\boards\\board_test.sutu';

    await saveDesktopBoardRuntime(createRuntimeBoardState(), targetPath, false, {
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });

    const snapshot = await loadManagedSnapshotFromSutuBoard(targetPath, 'item_b');

    expect(snapshot?.width).toBe(800);
    expect(snapshot?.height).toBe(360);
  });
  it('loads sutu snapshot transport with shell metadata and raster layers', async () => {
    const targetPath = 'C:\\boards\\board_test.sutu';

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
  it('loads desktop boards in lightweight mode by default', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);
    const boardState = createRuntimeBoardState();
    const boardForDisk = {
      ...boardState.board,
      items: boardState.board.items.slice(0, 1).map((item) => ({
        ...item,
        source: {
          ...item.source,
          path: `${layout.managedRootRelative}/${item.id}.ora`,
        },
      })),
    };

    textFiles.set(targetPath, JSON.stringify({ board: boardForDisk }, null, 2));

    const runtimeBoard = await loadDesktopBoardRuntime(targetPath);

    expect(runtimeBoard.managedSnapshots).toEqual({});
    expect(runtimeBoard.previews.item_a?.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(
      true
    );
  });

  it('loads desktop board shell without waiting for persisted previews', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);
    const previewDataUrl = 'data:image/png;base64,RESTORED=';
    const boardState = createRuntimeBoardState();
    const boardForDisk = {
      ...boardState.board,
      items: boardState.board.items.slice(0, 1).map((item) => ({
        ...item,
        source: {
          ...item.source,
          path: `${layout.managedRootRelative}/${item.id}.ora`,
        },
      })),
    };

    textFiles.set(targetPath, JSON.stringify({ board: boardForDisk }, null, 2));
    textFiles.set(`${normalizePath(layout.previewDir)}/item_a.txt`, previewDataUrl);

    const runtimeBoard = await loadDesktopBoardRuntimeShell(targetPath);

    expect(runtimeBoard.previews.item_a?.dataUrl).not.toBe(previewDataUrl);
    expect(runtimeBoard.previews.item_a?.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(
      true
    );
    expect(runtimeBoard.managedSnapshots).toEqual({});
  });

  it('restores persisted preview data before falling back to placeholder', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);
    const previewDataUrl = 'data:image/png;base64,RESTORED=';
    const boardState = createRuntimeBoardState();
    const boardForDisk = {
      ...boardState.board,
      items: boardState.board.items.slice(0, 1).map((item) => ({
        ...item,
        source: {
          ...item.source,
          path: `${layout.managedRootRelative}/${item.id}.ora`,
        },
      })),
    };

    textFiles.set(targetPath, JSON.stringify({ board: boardForDisk }, null, 2));
    textFiles.set(`${normalizePath(layout.previewDir)}/item_a.txt`, previewDataUrl);
    desktopSnapshots.set(`${normalizePath(layout.managedCanvasDir)}/item_a.ora`, createSnapshot());

    const runtimeBoard = await loadDesktopBoardRuntime(targetPath);

    expect(runtimeBoard.previews.item_a?.dataUrl).toBe(previewDataUrl);
  });

  it('hydrates desktop preview data separately after shell load', async () => {
    const targetPath = 'C:\\boards\\board_test.sutuboard';
    const layout = computeDesktopBoardPathLayout(targetPath);
    const previewDataUrl = 'data:image/png;base64,RESTORED=';
    const boardState = createRuntimeBoardState();
    const boardForDisk = {
      ...boardState.board,
      items: boardState.board.items.slice(0, 1).map((item) => ({
        ...item,
        source: {
          ...item.source,
          path: `${layout.managedRootRelative}/${item.id}.ora`,
        },
      })),
    };

    textFiles.set(targetPath, JSON.stringify({ board: boardForDisk }, null, 2));
    textFiles.set(`${normalizePath(layout.previewDir)}/item_a.txt`, previewDataUrl);

    const runtimeBoard = await loadDesktopBoardRuntimeShell(targetPath);
    const previews = await hydrateDesktopBoardPreviews(targetPath, runtimeBoard.board);

    expect(previews.item_a?.dataUrl).toBe(previewDataUrl);
  });
});
