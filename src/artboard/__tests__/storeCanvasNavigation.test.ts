import type { ProjectDataV2 } from '@/platform/formats/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
  ArtboardReturnCommitState,
} from '@/artboard/types';

const mocks = vi.hoisted(() => ({
  canUseReturnFastPath: vi.fn(() => false),
  startBackgroundReturnCommit: vi.fn(),
  persistRecentBoardReference: vi.fn(),
  loadManagedSnapshotTransportFromSutuBoard: vi.fn(),
  activateLinkedCanvasEntry: vi.fn(),
  createArtboardLinkedSession: vi.fn(),
  getCanvasDirtyTileSnapshot: vi.fn(),
  useDocumentStoreGetState: vi.fn(),
  loadProjectSnapshotFromDesktopPath: vi.fn(),
}));

vi.mock('@/artboard/projectBridge', () => ({
  cloneProjectSnapshot: vi.fn((value) => value),
  loadProjectSnapshotFromDesktopPath: mocks.loadProjectSnapshotFromDesktopPath,
}));

vi.mock('@/artboard/persistence', () => ({
  getCurrentRuntimeKind: vi.fn(() => 'tauri'),
  isSutuBoardPath: vi.fn((path: string) => path.toLowerCase().endsWith('.sutu')),
  loadManagedSnapshotTransportFromSutuBoard: mocks.loadManagedSnapshotTransportFromSutuBoard,
  persistRecentBoardReference: mocks.persistRecentBoardReference,
}));

vi.mock('@/artboard/linkedCanvasSession', () => ({
  activateLinkedCanvasEntry: mocks.activateLinkedCanvasEntry,
  createArtboardLinkedSession: mocks.createArtboardLinkedSession,
}));

vi.mock('@/artboard/perf', () => ({
  finishArtboardFlow: vi.fn(),
  markArtboardFlow: vi.fn(),
  startArtboardFlow: vi.fn(() => 'return-flow-1'),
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
import { resetDesktopManagedSnapshotCache } from '@/artboard/snapshotCache';
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';

type TestCanvasState = {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  managedSnapshots: Record<string, ProjectDataV2>;
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  sutuSession: null;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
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
    boardPath: 'C:/artboards/board.sutu',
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
function createTransport(snapshot: ProjectDataV2) {
  return {
    projectShell: {
      ...snapshot,
      layers: snapshot.layers.map((layer) => ({
        ...layer,
        layerPngBytes: undefined,
      })),
    },
    rasterLayers: [
      {
        id: snapshot.layers[0]?.id ?? 'layer-1',
        rgbaBytes: [1, 2, 3, 4],
        rgbaWidth: 1,
        rgbaHeight: 1,
        rgbaCodec: 'raw_rgba' as const,
      },
    ],
  };
}

function createState(): TestCanvasState {
  return {
    appMode: 'canvas-edit',
    currentBoard: createBoard(),
    currentBoardPath: 'C:/artboards/board.sutu',
    isBoardTempPath: false,
    managedSnapshots: {},
    canvasProjectDataCache: {},
    sutuSession: null,
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
    pendingDirtyTilesByItem: {},
    pendingDirtyTilePayloadsByItem: {},
    itemSyncStatuses: {},
    linkedSession: createLinkedSession(),
    pendingResizeSync: null,
    canvasEntryState: 'ready',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
    returnCommitState: 'idle',
    returnCommitItemId: null,
    returnCommitSessionId: null,
    returnCommitError: null,
    previewUrls: {},
    persistedPreviewDataUrls: {},
    displayPreviewCanvases: {},
    selectedItemId: 'item-1',
  };
}

describe('storeCanvasNavigation enterSelectedCanvasAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDesktopManagedSnapshotCache();
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.loadManagedSnapshotTransportFromSutuBoard.mockResolvedValue(
      createTransport(createSnapshot())
    );
    mocks.loadProjectSnapshotFromDesktopPath.mockResolvedValue(createSnapshot());
    mocks.createArtboardLinkedSession.mockImplementation((value) => value);
    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: { resolveProjectData: () => Promise<unknown>; onHydrationSettled?: () => void }) => {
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
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';

    const returned = await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard.items[0] ?? null,
      persistCurrentBoardState: vi.fn(async () => true),
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(mocks.loadManagedSnapshotTransportFromSutuBoard).toHaveBeenCalledWith(
      'C:/artboards/board.sutu',
      'item-1'
    );
  });

  it('defers background board persist until hydration settles when snapshot is warm', async () => {
    const state = createState();
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';
    state.managedSnapshots = {
      'item-1': createSnapshot(),
    };
    const events: string[] = [];
    let settleHydration: (() => void) | null = null;
    let resolvePersist: ((value: boolean) => void) | null = null;
    const persistCurrentBoardState = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          events.push('persist:start');
          resolvePersist = resolve;
        })
    );

    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: {
        onHydrationSettled?: () => void;
        initialProjectData?: { cacheSource?: string };
      }) => {
        settleHydration = args.onHydrationSettled ?? null;
        expect(args.initialProjectData?.cacheSource).toBe('store-managed-snapshot');
        events.push('activate');
        return 'session_test';
      }
    );

    const returned = await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard?.items[0] ?? null,
      persistCurrentBoardState,
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(events).toEqual(['activate']);
    expect(persistCurrentBoardState).not.toHaveBeenCalled();
    expect(settleHydration).not.toBeNull();

    const settleWarmHydration = settleHydration as unknown as () => void;
    settleWarmHydration();
    await Promise.resolve();

    expect(events).toEqual(['activate', 'persist:start']);
    expect(persistCurrentBoardState).toHaveBeenCalledTimes(1);
    expect(persistCurrentBoardState).toHaveBeenCalledWith('none', 'internal');
    expect(resolvePersist).not.toBeNull();
  });

  it('defers board persist until hydration settles after a cold sutu transport load', async () => {
    const state = createState();
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';
    state.managedSnapshots = {};
    const events: string[] = [];
    let settleHydration: (() => void) | null = null;
    let resolveSnapshot!: (value: ReturnType<typeof createTransport> | null) => void;
    const snapshotPromise = new Promise<ReturnType<typeof createTransport> | null>((resolve) => {
      resolveSnapshot = resolve;
    });

    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: {
        resolveProjectData: () => Promise<unknown>;
        onHydrationSettled?: () => void;
        initialProjectData?: unknown;
      }) => {
        settleHydration = args.onHydrationSettled ?? null;
        events.push('activate');
        expect(args.initialProjectData).toBeNull();
        void args.resolveProjectData();
        return 'session_test';
      }
    );
    mocks.loadManagedSnapshotTransportFromSutuBoard.mockImplementation(() => {
      events.push('snapshot:read');
      return snapshotPromise;
    });
    const persistCurrentBoardState = vi.fn(async () => {
      events.push('persist:start');
      return true;
    });

    const returned = await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard?.items[0] ?? null,
      persistCurrentBoardState,
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(events).toEqual(['activate', 'snapshot:read']);
    expect(persistCurrentBoardState).not.toHaveBeenCalled();

    resolveSnapshot(createTransport(createSnapshot()));
    await snapshotPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(persistCurrentBoardState).not.toHaveBeenCalled();
    expect(settleHydration).not.toBeNull();

    const settleColdHydration = settleHydration as unknown as () => void;
    settleColdHydration();
    await Promise.resolve();

    expect(events).toContain('persist:start');
    expect(persistCurrentBoardState).toHaveBeenCalledTimes(1);
    expect(persistCurrentBoardState).toHaveBeenCalledWith('none', 'internal');
  });

  it('reuses cached sutu transport on re-enter after a fast return', async () => {
    const state = createState();
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';
    state.managedSnapshots = {};
    const sources: string[] = [];

    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: {
        resolveProjectData: () => Promise<{ sourceKind?: string } | null>;
        initialProjectData?: { sourceKind?: string } | null;
      }) => {
        if (args.initialProjectData) {
          sources.push(args.initialProjectData.sourceKind ?? 'missing');
          return 'session_test';
        }
        void args.resolveProjectData().then((resolved) => {
          sources.push(resolved?.sourceKind ?? 'missing');
        });
        return 'session_test';
      }
    );

    await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard?.items[0] ?? null,
      persistCurrentBoardState: vi.fn(async () => true),
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';
    state.managedSnapshots = {};

    await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard?.items[0] ?? null,
      persistCurrentBoardState: vi.fn(async () => true),
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sources).toEqual(['disk', 'memory']);
    expect(mocks.loadManagedSnapshotTransportFromSutuBoard).toHaveBeenCalledTimes(1);
  });
  it('allows entering canvas again while a previous return commit is still saving', async () => {
    const state = createState();
    state.appMode = 'artboard-browse';
    state.canvasEntryState = 'idle';
    state.returnCommitState = 'saving-board';
    state.returnCommitItemId = 'item-1';
    state.returnCommitSessionId = 'return_commit_1';

    const returned = await enterSelectedCanvasAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      selectedItem: state.currentBoard?.items[0] ?? null,
      persistCurrentBoardState: vi.fn(async () => true),
      cancelPendingAutosave: vi.fn(),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(mocks.activateLinkedCanvasEntry).toHaveBeenCalledTimes(1);
  });
});

describe('storeCanvasNavigation returnToBoardAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDesktopManagedSnapshotCache();
    mocks.canUseReturnFastPath.mockReturnValue(false);
    mocks.useDocumentStoreGetState.mockReturnValue({
      isDirty: true,
      width: 640,
      height: 360,
      dpi: 72,
    });
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.startBackgroundReturnCommit.mockResolvedValue(undefined);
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
  });
  it('preserves the current board viewport instead of restoring the enter-time linked viewport', async () => {
    mocks.canUseReturnFastPath.mockReturnValue(true);
    const state = createState();
    if (!state.currentBoard || !state.linkedSession) {
      throw new Error('Missing board navigation state');
    }
    state.currentBoard = {
      ...state.currentBoard,
      viewport: { scale: 1.75, offsetX: 222, offsetY: 333 },
    };
    state.linkedSession = {
      ...state.linkedSession,
      viewport: { scale: 2, offsetX: 30, offsetY: 40 },
    };

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(state.currentBoard?.viewport).toEqual({
      scale: 1.75,
      offsetX: 222,
      offsetY: 333,
    });
  });

  it('switches to artboard immediately and starts the background return commit without prebuilding', async () => {
    const state = createState();
    const events: string[] = [];
    const persistCurrentBoardState = vi.fn(async () => true);
    const schedulePersistRetry = vi.fn();

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        events.push(`set:${partial.appMode ?? state.appMode}:${partial.returnCommitState ?? '-'}`);
        Object.assign(state, partial);
      },
      persistCurrentBoardState,
      schedulePersistRetry,
    });

    expect(returned).toBe(true);
    expect(events[0]).toBe('set:artboard-browse:building-snapshot');
    expect(state.appMode).toBe('artboard-browse');
    expect(state.canvasEntryState).toBe('idle');
    expect(state.linkedSession).not.toBeNull();
    expect(mocks.startBackgroundReturnCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 'item-1',
        returnCommitSessionId: expect.any(String),
        dirtyTileSnapshot: {
          'layer-1': [{ x: 7, y: 8 }],
        },
      })
    );
    expect(mocks.startBackgroundReturnCommit.mock.calls[0]?.[0]).not.toHaveProperty(
      'initialSnapshot'
    );
    const backgroundCommitArgs = mocks.startBackgroundReturnCommit.mock.calls[0]?.[0];
    expect(backgroundCommitArgs).toBeDefined();
    if (!backgroundCommitArgs) {
      throw new Error('Missing background commit args');
    }
    expect(backgroundCommitArgs).not.toHaveProperty('persistBoard');
    expect(typeof backgroundCommitArgs.scheduleDeferredPersist).toBe('function');
    backgroundCommitArgs.scheduleDeferredPersist();
    expect(schedulePersistRetry).toHaveBeenCalledTimes(1);
    expect(persistCurrentBoardState).not.toHaveBeenCalled();
  });
});
