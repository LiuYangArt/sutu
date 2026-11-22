import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type {
  ArtboardDocumentV1,
  ArtboardRuntimeBoardState,
  SaveDesktopBoardRuntimeOptions,
} from '@/artboard/types';

const mocks = vi.hoisted(() => ({
  saveDialog: vi.fn(),
  saveWebBoardRuntime: vi.fn(),
  saveDesktopBoardRuntime: vi.fn(),
  persistRecentBoardReference: vi.fn(),
}));

vi.mock('@/artboard/workspaceSaveDialog', () => ({
  promptForWorkspaceSavePath: mocks.saveDialog,
  createWorkspaceSaveAction:
    (args: {
      clearAutosaveTimer: () => void;
      persist: (
        saveAs: boolean,
        writeMode: 'none' | 'dirty' | 'all',
        trigger: 'internal' | 'explicit' | 'autosave'
      ) => Promise<boolean>;
    }) =>
    async (
      saveAs = false,
      writeMode: 'none' | 'dirty' | 'all' = 'all',
      trigger: 'internal' | 'explicit' | 'autosave' = 'internal'
    ) => {
      args.clearAutosaveTimer();
      return await args.persist(saveAs, writeMode, trigger);
    },
}));

vi.mock('@/artboard/persistence', () => ({
  deleteWebManagedObject: vi.fn(),
  getCurrentRuntimeKind: vi.fn(() => 'tauri'),
  importDesktopBoardRuntimeToWorkspace: vi.fn(),
  isSutuBoardPath: vi.fn((path: string) => path.toLowerCase().endsWith('.sutu')),
  listSutuCheckpoints: vi.fn(async () => []),
  loadPersistedArtboardSession: vi.fn(() => ({
    version: 1,
    recentBoardId: null,
    recentDesktopBoardPath: null,
    recentWebBoardId: null,
    linkedSession: null,
  })),
  loadSutuCheckpointRuntime: vi.fn(),
  loadWebBoardRuntime: vi.fn(),
  persistRecentBoardReference: mocks.persistRecentBoardReference,
  saveDesktopBoardRuntime: mocks.saveDesktopBoardRuntime,
  saveWebBoardRuntime: mocks.saveWebBoardRuntime,
}));

vi.mock('@/artboard/projectBridge', () => ({
  cloneProjectSnapshot: vi.fn((snapshot: ProjectDataV2) => structuredClone(snapshot)),
  createBlankProjectSnapshot: vi.fn(),
}));

vi.mock('@/artboard/startup', () => ({
  resolveStartupArtboardAppMode: vi.fn(() => 'canvas-edit'),
}));

vi.mock('@/artboard/canvasEntry', () => ({
  getCanvasHydrationErrorMessage: vi.fn((error: unknown) =>
    error instanceof Error ? error.message : String(error)
  ),
}));

vi.mock('@/artboard/linkedCanvasSession', () => ({
  activateLinkedCanvasEntry: vi.fn(),
  createArtboardLinkedSession: vi.fn(),
}));

vi.mock('@/artboard/perf', () => ({
  startArtboardPerf: vi.fn(() => vi.fn()),
}));

vi.mock('@/artboard/sutuCheckpointPreference', () => ({
  resolveSutuCheckpointReason: vi.fn(() => 'manual-save-sync'),
}));

import { useArtboardStore } from '@/stores/artboard';

function createSnapshot(): ProjectDataV2 {
  return {
    width: 64,
    height: 64,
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
        layerPngBytes: [1, 2, 3],
      },
    ],
    thumbnailPngBytes: [4, 5],
    flattenedPngBytes: [6, 7],
  };
}

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-1',
    title: 'Board',
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    storageKind: 'web-managed',
    items: [
      {
        id: 'item-1',
        kind: 'canvas',
        name: 'Canvas 1',
        source: {
          ownership: 'managed',
          runtime: 'web-managed',
          webObjectId: 'object-1',
          format: 'ora',
        },
        documentSize: { width: 64, height: 64, dpi: 72 },
        transform: { x: 0, y: 0, scale: 1 },
        preview: {
          cacheKey: 'preview-1',
          width: 64,
          height: 64,
          updatedAtMs: 1,
          sourceVersion: null,
        },
      },
    ],
    lastOpenedItemId: 'item-1',
    snapEnabled: false,
    gridEnabled: false,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function createRuntimeBoard(boardPath: string | null): ArtboardRuntimeBoardState {
  const board = createBoard();
  const baseItem = board.items[0];
  if (!baseItem) {
    throw new Error('expected base artboard item');
  }
  board.items.push({
    ...baseItem,
    id: 'item-2',
    name: 'Canvas 2',
    source: {
      ownership: 'managed',
      runtime: 'web-managed',
      webObjectId: 'object-2',
      format: 'ora',
    },
    preview: {
      cacheKey: 'preview-2',
      width: 64,
      height: 64,
      updatedAtMs: 1,
      sourceVersion: null,
    },
  });
  return {
    board,
    boardPath,
    isBoardTempPath: false,
    previews: {
      'item-1': {
        itemId: 'item-1',
        dataUrl: 'data:image/png;base64,AQID',
      },
      'item-2': {
        itemId: 'item-2',
        dataUrl: 'data:image/png;base64,BAUG',
      },
    },
    managedSnapshots: {
      'item-1': createSnapshot(),
      'item-2': createSnapshot(),
    },
    sutuSession: null,
  };
}

function seedStore(boardPath: string | null): void {
  const runtimeBoard = createRuntimeBoard(boardPath);
  useArtboardStore.setState({
    appMode: 'artboard-browse',
    currentBoard: runtimeBoard.board,
    currentBoardPath: boardPath,
    isBoardTempPath: false,
    selectedItemId: 'item-1',
    previewUrls: {},
    persistedPreviewDataUrls: {
      'item-1': 'data:image/png;base64,AQID',
      'item-2': 'data:image/png;base64,BAUG',
    },
    displayPreviewCanvases: {},
    managedSnapshots: runtimeBoard.managedSnapshots,
    canvasProjectDataCache: {},
    sutuSession: null,
    workspaceDirtyItemIds: { 'item-1': true },
    dirtyManagedItemIds: { 'item-1': true },
    dirtyPreviewItemIds: { 'item-1': true },
    pendingDirtyTilesByItem: {
      'item-1': {
        'layer-1': [{ x: 0, y: 0 }],
      },
    },
    pendingDirtyTilePayloadsByItem: {
      'item-1': {
        'layer-1': [
          {
            x: 0,
            y: 0,
            rgbaBytes: [1, 2, 3, 4],
            rgbaByteLength: 4,
            rgbaCodec: 'raw_rgba',
          },
        ],
      },
    },
    itemSyncStatuses: {},
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'ready',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    pendingDeleteItemId: null,
    workspaceSize: { width: 0, height: 0 },
    isLoading: false,
    isSaving: false,
  });
}

describe('artboard explicit desktop save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useArtboardStore.setState({
      currentBoard: null,
      currentBoardPath: null,
    });
    mocks.saveWebBoardRuntime.mockImplementation(async (state: ArtboardRuntimeBoardState) =>
      structuredClone(state)
    );
    mocks.saveDesktopBoardRuntime.mockImplementation(async (state: ArtboardRuntimeBoardState) =>
      structuredClone(state)
    );
    mocks.saveDialog.mockResolvedValue('C:/artboards/save-as.sutu');
  });

  it('uses dirty write mode with dirty payloads for explicit saves to an existing path', async () => {
    seedStore('C:/artboards/board.sutu');

    const saved = await useArtboardStore.getState().saveCurrentBoard(false, 'all', 'explicit');

    expect(saved).toBe(true);
    expect(mocks.saveDesktopBoardRuntime).toHaveBeenCalledTimes(1);
    const options = mocks.saveDesktopBoardRuntime.mock.calls[0]?.[3] as
      | SaveDesktopBoardRuntimeOptions
      | undefined;
    expect(options).toMatchObject({
      managedSnapshotWriteMode: 'dirty',
      previewWriteMode: 'dirty',
      dirtyItemIds: ['item-1'],
      dirtyPreviewItemIds: ['item-1'],
      dirtyTilesByItem: {
        'item-1': {
          'layer-1': [{ x: 0, y: 0 }],
        },
      },
      dirtyTilePayloadsByItem: {
        'item-1': {
          'layer-1': [
            expect.objectContaining({
              x: 0,
              y: 0,
              rgbaByteLength: 4,
              rgbaCodec: 'raw_rgba',
            }),
          ],
        },
      },
    });
  });

  it('persists only dirty web managed snapshots for dirty saves', async () => {
    seedStore('C:/artboards/board.sutu');

    const saved = await useArtboardStore.getState().saveCurrentBoard(false, 'dirty', 'autosave');

    expect(saved).toBe(true);
    expect(mocks.saveWebBoardRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.saveWebBoardRuntime.mock.calls[0]?.[1]).toEqual({
      managedSnapshotItemIdsToPersist: ['item-1'],
    });
    expect(useArtboardStore.getState().managedSnapshots['item-1']).toEqual(createSnapshot());
    expect(useArtboardStore.getState().managedSnapshots['item-2']).toEqual(createSnapshot());
  });

  it('persists all web managed snapshots for all saves', async () => {
    seedStore('C:/artboards/board.sutu');

    const saved = await useArtboardStore.getState().saveCurrentBoard(false, 'all', 'explicit');

    expect(saved).toBe(true);
    expect(mocks.saveWebBoardRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.saveWebBoardRuntime.mock.calls[0]?.[1]).toBeUndefined();
    expect(useArtboardStore.getState().managedSnapshots['item-1']).toEqual(createSnapshot());
    expect(useArtboardStore.getState().managedSnapshots['item-2']).toEqual(createSnapshot());
  });

  it('uses full write mode for save as', async () => {
    seedStore('C:/artboards/board.sutu');

    const saved = await useArtboardStore.getState().saveCurrentBoard(true, 'all', 'explicit');

    expect(saved).toBe(true);
    expect(mocks.saveDialog).toHaveBeenCalledTimes(1);
    const options = mocks.saveDesktopBoardRuntime.mock.calls[0]?.[3] as
      | SaveDesktopBoardRuntimeOptions
      | undefined;
    expect(options).toMatchObject({
      managedSnapshotWriteMode: 'all',
      previewWriteMode: 'all',
    });
  });

  it('#2 keeps pending .sutu changes across internal workspace saves', async () => {
    seedStore('C:/artboards/board.sutu');

    expect(await useArtboardStore.getState().saveCurrentBoard(false, 'dirty', 'internal')).toBe(
      true
    );

    let state = useArtboardStore.getState();
    expect(mocks.saveDesktopBoardRuntime).not.toHaveBeenCalled();
    expect(state.workspaceDirtyItemIds).toEqual({});
    expect(state.dirtyManagedItemIds).toEqual({ 'item-1': true });
    expect(state.dirtyPreviewItemIds).toEqual({ 'item-1': true });
    expect(Object.keys(state.pendingDirtyTilesByItem)).toEqual(['item-1']);
    expect(Object.keys(state.pendingDirtyTilePayloadsByItem)).toEqual(['item-1']);

    expect(await useArtboardStore.getState().saveCurrentBoard(false, 'all', 'explicit')).toBe(true);

    const options = mocks.saveDesktopBoardRuntime.mock.calls[0]?.[3] as
      | SaveDesktopBoardRuntimeOptions
      | undefined;
    expect(options).toMatchObject({ managedSnapshotWriteMode: 'dirty', dirtyItemIds: ['item-1'] });
    state = useArtboardStore.getState();
    expect(state.dirtyManagedItemIds).toEqual({});
    expect(state.pendingDirtyTilesByItem).toEqual({});
    expect(state.pendingDirtyTilePayloadsByItem).toEqual({});
  });

  it('drops pending .sutu changes on internal saves when no .sutu target exists', async () => {
    seedStore(null);

    expect(await useArtboardStore.getState().saveCurrentBoard(false, 'dirty', 'internal')).toBe(
      true
    );

    const state = useArtboardStore.getState();
    expect(state.workspaceDirtyItemIds).toEqual({});
    expect(state.dirtyManagedItemIds).toEqual({});
    expect(state.pendingDirtyTilePayloadsByItem).toEqual({});
  });

  it('#3 does not revert canvas or board changes made while a save is running', async () => {
    seedStore('C:/artboards/board.sutu');
    const newerSnapshot = { ...createSnapshot(), thumbnailPngBytes: [9, 9] };
    mocks.saveWebBoardRuntime.mockImplementationOnce(async (state: ArtboardRuntimeBoardState) => {
      const live = useArtboardStore.getState();
      const board = live.currentBoard;
      if (!board) throw new Error('expected board');
      useArtboardStore.setState({
        currentBoard: {
          ...board,
          items: board.items.map((item) =>
            item.id === 'item-2' ? { ...item, transform: { x: 50, y: 60, scale: 1 } } : item
          ),
        },
        managedSnapshots: { ...live.managedSnapshots, 'item-1': newerSnapshot },
        workspaceDirtyItemIds: { ...live.workspaceDirtyItemIds, 'item-1': true },
        dirtyManagedItemIds: { ...live.dirtyManagedItemIds, 'item-1': true },
      });
      return structuredClone(state);
    });

    expect(await useArtboardStore.getState().saveCurrentBoard(false, 'dirty', 'internal')).toBe(
      true
    );

    const state = useArtboardStore.getState();
    expect(state.managedSnapshots['item-1']).toBe(newerSnapshot);
    expect(state.workspaceDirtyItemIds).toEqual({ 'item-1': true });
    expect(state.dirtyManagedItemIds).toEqual({ 'item-1': true });
    expect(state.currentBoard?.items[1]?.transform).toEqual({ x: 50, y: 60, scale: 1 });
  });

  it('leaves a board opened during the save untouched', async () => {
    seedStore('C:/artboards/board.sutu');
    const otherBoard = { ...createBoard(), boardId: 'board-2', items: [] };
    mocks.saveWebBoardRuntime.mockImplementationOnce(async (state: ArtboardRuntimeBoardState) => {
      useArtboardStore.setState({
        currentBoard: otherBoard,
        currentBoardPath: null,
        workspaceDirtyItemIds: {},
        dirtyManagedItemIds: {},
      });
      return structuredClone(state);
    });

    expect(await useArtboardStore.getState().saveCurrentBoard(false, 'all', 'explicit')).toBe(true);

    const state = useArtboardStore.getState();
    expect(state.currentBoard).toBe(otherBoard);
    expect(state.currentBoardPath).toBeNull();
    expect(state.isSaving).toBe(false);
    expect(mocks.persistRecentBoardReference).not.toHaveBeenCalled();
  });

  it('requests a workspace path when no saved path exists', async () => {
    seedStore(null);

    const saved = await useArtboardStore.getState().saveCurrentBoard(true, 'all', 'explicit');

    expect(saved).toBe(true);
    expect(mocks.saveDialog).toHaveBeenCalledWith(null);
  });
});
