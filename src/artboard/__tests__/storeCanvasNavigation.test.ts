import type { ProjectDataV2 } from '@/platform/formats/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
  ArtboardReturnCommitState,
} from '@/artboard/types';

const mocks = vi.hoisted(() => ({
  buildCurrentProjectSnapshot: vi.fn(),
  canUseReturnFastPath: vi.fn(() => false),
  startBackgroundReturnCommit: vi.fn(),
  persistRecentBoardReference: vi.fn(),
  loadManagedSnapshotFromSutuBoard: vi.fn(),
  activateLinkedCanvasEntry: vi.fn(),
  createArtboardLinkedSession: vi.fn(),
  getCanvasDirtyTileSnapshot: vi.fn(),
  useDocumentStoreGetState: vi.fn(),
}));

vi.mock('@/artboard/projectBridge', () => ({
  buildCurrentProjectSnapshot: mocks.buildCurrentProjectSnapshot,
  cloneProjectSnapshot: vi.fn((value) => value),
  loadProjectSnapshotFromDesktopPath: vi.fn(),
}));

vi.mock('@/artboard/persistence', () => ({
  getCurrentRuntimeKind: vi.fn(() => 'tauri'),
  isSutuBoardPath: vi.fn((path: string) => path.toLowerCase().endsWith('.sutu')),
  loadManagedSnapshotFromSutuBoard: mocks.loadManagedSnapshotFromSutuBoard,
  persistRecentBoardReference: mocks.persistRecentBoardReference,
}));

vi.mock('@/artboard/linkedCanvasSession', () => ({
  activateLinkedCanvasEntry: mocks.activateLinkedCanvasEntry,
  createArtboardLinkedSession: mocks.createArtboardLinkedSession,
}));

vi.mock('@/artboard/perf', () => ({
  startArtboardPerf: vi.fn(() => vi.fn()),
}));

vi.mock('@/artboard/returnCommit', () => ({
  canUseReturnFastPath: mocks.canUseReturnFastPath,
  startBackgroundReturnCommit: mocks.startBackgroundReturnCommit,
}));

vi.mock('@/stores/document', () => ({
  useDocumentStore: {
    getState: mocks.useDocumentStoreGetState,
  },
}));

vi.mock('@/stores/canvasDirtyTiles', () => ({
  getCanvasDirtyTileSnapshot: mocks.getCanvasDirtyTileSnapshot,
}));

import { enterSelectedCanvasAction, returnToBoardAction } from '@/artboard/storeCanvasNavigation';

type TestCanvasState = {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  managedSnapshots: Record<string, ProjectDataV2>;
  sutuSession: null;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitError: string | null;
  previewUrls: Record<string, string>;
  selectedItemId: string | null;
};

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-1',
    title: 'Board',
    viewport: { scale: 1, offsetX: 12, offsetY: 24 },
    storageKind: 'desktop-file',
    items: [
      {
        id: 'item-1',
        kind: 'canvas',
        name: 'Canvas 1',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          path: 'C:/artboards/canvas-1.sutu',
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
      },
    ],
    lastOpenedItemId: 'item-1',
    snapEnabled: false,
    gridEnabled: false,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function createLinkedSession(): ArtboardLinkedSessionState {
  return {
    boardId: 'board-1',
    boardPath: 'C:/artboards/board.sutuboard',
    itemId: 'item-1',
    viewport: { scale: 2, offsetX: 30, offsetY: 40 },
    selectedItemId: 'item-1',
    storageKind: 'desktop-file',
    sourcePath: 'C:/artboards/canvas-1.sutu',
    sourceWebObjectId: null,
    sourceFormat: 'ora',
    isBoardTempPath: false,
  };
}

function createSnapshot(): ProjectDataV2 {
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
        isBackground: false,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: [1, 2, 3],
      },
    ],
    thumbnailPngBytes: [9, 9, 9],
  };
}

function createState(): TestCanvasState {
  return {
    appMode: 'canvas-edit',
    currentBoard: createBoard(),
    currentBoardPath: 'C:/artboards/board.sutuboard',
    isBoardTempPath: false,
    managedSnapshots: {},
    sutuSession: null,
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
    pendingDirtyTilesByItem: {},
    itemSyncStatuses: {},
    linkedSession: createLinkedSession(),
    pendingResizeSync: null,
    canvasEntryState: 'ready',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    returnCommitState: 'idle',
    returnCommitItemId: null,
    returnCommitError: null,
    previewUrls: {},
    selectedItemId: 'item-1',
  };
}

describe('storeCanvasNavigation enterSelectedCanvasAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.loadManagedSnapshotFromSutuBoard.mockResolvedValue(createSnapshot());
    mocks.createArtboardLinkedSession.mockImplementation((value) => value);
    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: { resolveProjectData: () => Promise<unknown> }) => {
        void args.resolveProjectData();
        return 'session_test';
      }
    );
  });

  it('loads missing managed snapshots from the current sutu head on demand', async () => {
    const state = createState();
    const sutuBoard = createBoard();
    const firstItem = sutuBoard.items[0]!;
    sutuBoard.items = [
      {
        ...firstItem,
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          format: 'ora',
        },
      },
    ];
    state.currentBoard = sutuBoard;
    state.currentBoardPath = 'C:/artboards/board.sutu';
    state.selectedItemId = 'item-1';

    const returned = await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard.items[0] ?? null,
      persistCurrentBoardState: vi.fn(async () => true),
      cancelPendingAutosave: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(mocks.loadManagedSnapshotFromSutuBoard).toHaveBeenCalledWith(
      'C:/artboards/board.sutu',
      'item-1'
    );
  });
});
describe('storeCanvasNavigation returnToBoardAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canUseReturnFastPath.mockReturnValue(false);
    mocks.useDocumentStoreGetState.mockReturnValue({
      isDirty: true,
      width: 640,
      height: 360,
      dpi: 72,
    });
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.startBackgroundReturnCommit.mockImplementation(() => undefined);
    mocks.getCanvasDirtyTileSnapshot.mockReturnValue({
      'layer-1': [{ x: 7, y: 8 }],
    });
  });

  it('uses the zero-change fast path without starting a background commit', async () => {
    mocks.canUseReturnFastPath.mockReturnValue(true);
    const state = createState();

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(state.appMode).toBe('artboard-browse');
    expect(state.linkedSession).toBeNull();
    expect(mocks.startBackgroundReturnCommit).not.toHaveBeenCalled();
    expect(mocks.buildCurrentProjectSnapshot).not.toHaveBeenCalled();
  });
  it('prepares snapshot before switching app mode and forwards it to background commit', async () => {
    const state = createState();
    const snapshot = createSnapshot();
    const events: string[] = [];
    mocks.buildCurrentProjectSnapshot.mockImplementation(async () => {
      events.push(`snapshot:${state.appMode}`);
      return snapshot;
    });

    const set = (partial: Partial<TestCanvasState>) => {
      events.push(`set:${partial.appMode ?? state.appMode}:${partial.returnCommitState ?? '-'}`);
      Object.assign(state, partial);
    };

    const returned = await returnToBoardAction({
      get: () => state,
      set,
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(events[0]).toBe('snapshot:canvas-edit');
    expect(events[1]).toBe('set:artboard-browse:building-snapshot');
    expect(state.appMode).toBe('artboard-browse');
    expect(mocks.startBackgroundReturnCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 'item-1',
        dirtyTileSnapshot: {
          'layer-1': [{ x: 7, y: 8 }],
        },
        initialSnapshot: snapshot,
      })
    );
  });

  it('stays in canvas mode when pre-return snapshot preparation fails', async () => {
    mocks.buildCurrentProjectSnapshot.mockRejectedValue(new Error('snapshot failed'));
    const state = createState();

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(false);
    expect(state.appMode).toBe('canvas-edit');
    expect(mocks.startBackgroundReturnCommit).not.toHaveBeenCalled();
  });
});
