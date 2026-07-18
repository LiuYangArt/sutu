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
} from '@/artboard/types';

const mocks = vi.hoisted(() => ({
  persistRecentBoardReference: vi.fn(),
  loadWebManagedObjectSnapshot: vi.fn(),
  activateLinkedCanvasEntry: vi.fn(),
  createArtboardLinkedSession: vi.fn(),
  buildCurrentProjectSnapshot: vi.fn(),
  getCanvasFlattenedImageDisplayCanvas: vi.fn(),
  canPrepareCanvasSnapshot: vi.fn(() => false),
}));

vi.mock('@/artboard/projectBridge', () => ({
  cloneProjectSnapshot: vi.fn((value) => value),
  buildCurrentProjectSnapshot: mocks.buildCurrentProjectSnapshot,
  getSnapshotDimensions: vi.fn((snapshot: ProjectDataV2) => ({
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
  })),
}));

vi.mock('@/stores/fileCanvasExport', () => ({
  getCanvasFlattenedImageDisplayCanvas: mocks.getCanvasFlattenedImageDisplayCanvas,
  canPrepareCanvasSnapshot: mocks.canPrepareCanvasSnapshot,
}));

vi.mock('@/artboard/persistence', () => ({
  getCurrentRuntimeKind: vi.fn(() => 'tauri'),
  loadWebManagedObjectSnapshot: mocks.loadWebManagedObjectSnapshot,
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

import {
  captureLinkedCanvasSnapshotAction,
  enterSelectedCanvasAction,
  returnToBoardAction,
} from '@/artboard/storeCanvasNavigation';
import { resetDesktopManagedSnapshotCache } from '@/artboard/snapshotCache';
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';
import { resetReturnRuntimeForTests } from '@/artboard/returnRuntime';
import { captureCanvasEntryRevisionToken } from '@/artboard/canvasEntryRevision';

async function flushBackgroundCommit(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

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
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  selectedItemId: string | null;
  returnRuntimeState: import('@/artboard/returnRuntime').ArtboardReturnRuntimeState | null;
  canvasEntryRevisionTokens: Record<
    string,
    import('@/artboard/canvasEntryRevision').CanvasEntryRevisionToken
  >;
};

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-1',
    title: 'Board',
    viewport: { scale: 1, offsetX: 12, offsetY: 24 },
    storageKind: 'web-managed',
    items: [
      {
        id: 'item-1',
        kind: 'canvas',
        name: 'Canvas 1',
        source: {
          ownership: 'managed',
          runtime: 'web-managed',
          webObjectId: 'canvas-object-1',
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
    storageKind: 'web-managed',
    sourcePath: null,
    sourceWebObjectId: 'canvas-object-1',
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
    thumbnailPngBytes: [1, 2, 3],
    flattenedPngBytes: [4, 5, 6],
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
    previewUrls: {},
    persistedPreviewDataUrls: {},
    displayPreviewCanvases: {},
    selectedItemId: 'item-1',
    returnRuntimeState: null,
    canvasEntryRevisionTokens: {},
  };
}

describe('storeCanvasNavigation enterSelectedCanvasAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDesktopManagedSnapshotCache();
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.loadWebManagedObjectSnapshot.mockResolvedValue(createSnapshot());
    mocks.buildCurrentProjectSnapshot.mockResolvedValue(createSnapshot());
    mocks.getCanvasFlattenedImageDisplayCanvas.mockResolvedValue(undefined);
    mocks.createArtboardLinkedSession.mockImplementation((value) => value);
    mocks.activateLinkedCanvasEntry.mockImplementation(
      (args: { resolveProjectData: () => Promise<unknown>; onHydrationSettled?: () => void }) => {
        void args.resolveProjectData();
        return 'session_test';
      }
    );
  });

  it('loads missing managed snapshots from the workspace repo on demand', async () => {
    const state = createState();
    state.selectedItemId = 'item-1';
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';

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
    expect(mocks.loadWebManagedObjectSnapshot).toHaveBeenCalledWith('canvas-object-1');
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
    expect(persistCurrentBoardState).toHaveBeenCalledWith('dirty', 'internal');
    expect(resolvePersist).not.toBeNull();
  });

  it('defers board persist until hydration settles after a cold repo load', async () => {
    const state = createState();
    state.appMode = 'artboard-browse';
    state.linkedSession = null;
    state.canvasEntryState = 'idle';
    state.managedSnapshots = {};
    const events: string[] = [];
    let settleHydration: (() => void) | null = null;
    let resolveSnapshot!: (value: ProjectDataV2 | null) => void;
    const snapshotPromise = new Promise<ProjectDataV2 | null>((resolve) => {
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
    mocks.loadWebManagedObjectSnapshot.mockImplementation(() => {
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

    resolveSnapshot(createSnapshot());
    await snapshotPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(persistCurrentBoardState).not.toHaveBeenCalled();
    expect(settleHydration).not.toBeNull();

    const settleColdHydration = settleHydration as unknown as () => void;
    settleColdHydration();
    await Promise.resolve();

    expect(events).toContain('persist:start');
    expect(persistCurrentBoardState).toHaveBeenCalledTimes(1);
    expect(persistCurrentBoardState).toHaveBeenCalledWith('dirty', 'internal');
  });

  it('reuses cached workspace snapshot on re-enter after a fast return', async () => {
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

    expect(sources).toEqual(['memory', 'memory']);
    expect(mocks.loadWebManagedObjectSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('storeCanvasNavigation returnToBoardAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetReturnRuntimeForTests();
    resetDesktopManagedSnapshotCache();
    mocks.persistRecentBoardReference.mockResolvedValue(undefined);
    mocks.buildCurrentProjectSnapshot.mockResolvedValue(createSnapshot());
  });

  it('returns to artboard with a live runtime snapshot and clears the linked session', async () => {
    const state = createState();
    const persistCurrentBoardState = vi.fn(async () => true);

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
      persistCurrentBoardState,
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(state.appMode).toBe('artboard-browse');
    expect(state.linkedSession).toBeNull();
    expect(state.managedSnapshots['item-1']).toBeUndefined();
    await flushBackgroundCommit();
    expect(state.managedSnapshots['item-1']).toEqual(createSnapshot());
    expect(persistCurrentBoardState).toHaveBeenCalledWith('dirty', 'internal');
  });
  it('preserves the current board viewport instead of restoring the enter-time linked viewport', async () => {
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

  it('switches to artboard and schedules repo persistence after capturing the live snapshot', async () => {
    const state = createState();
    const events: string[] = [];
    const persistCurrentBoardState = vi.fn(async () => true);
    const schedulePersistRetry = vi.fn();

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        events.push(`set:${partial.appMode ?? state.appMode}`);
        Object.assign(state, partial);
      },
      persistCurrentBoardState,
      schedulePersistRetry,
    });

    expect(returned).toBe(true);
    expect(events[0]).toBe('set:artboard-browse');
    expect(state.appMode).toBe('artboard-browse');
    expect(state.canvasEntryState).toBe('ready');
    expect(state.linkedSession).toBeNull();
    await flushBackgroundCommit();
    expect(mocks.buildCurrentProjectSnapshot).toHaveBeenCalledWith({
      includeThumbnail: true,
      includeFlattenedImage: true,
      includeLayerPngBytes: true,
    });
    expect(state.previewUrls['item-1']).toBe('data:image/png;base64,BAUG');
    expect(state.persistedPreviewDataUrls['item-1']).toBe('data:image/png;base64,BAUG');
    expect(persistCurrentBoardState).toHaveBeenCalledWith('dirty', 'internal');
    expect(schedulePersistRetry).not.toHaveBeenCalled();
  });

  it('switches to browse before the snapshot promise settles', async () => {
    const state = createState();
    let resolveSnapshot: ((snapshot: ProjectDataV2) => void) | null = null;
    mocks.buildCurrentProjectSnapshot.mockReturnValue(
      new Promise<ProjectDataV2>((resolve) => {
        resolveSnapshot = resolve;
      })
    );

    const returned = await returnToBoardAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => Object.assign(state, partial),
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    });

    expect(returned).toBe(true);
    expect(state.appMode).toBe('artboard-browse');
    expect(state.returnRuntimeState?.phase).toBe('capturing');
    expect(state.managedSnapshots['item-1']).toBeUndefined();
    (resolveSnapshot as ((snapshot: ProjectDataV2) => void) | null)?.(createSnapshot());
    await flushBackgroundCommit();
    expect(state.managedSnapshots['item-1']).toEqual(createSnapshot());
  });

  it('does not start a second return commit for the same generation', async () => {
    const state = createState();
    let resolveSnapshot: ((snapshot: ProjectDataV2) => void) | null = null;
    mocks.buildCurrentProjectSnapshot.mockReturnValue(
      new Promise<ProjectDataV2>((resolve) => {
        resolveSnapshot = resolve;
      })
    );
    const args = {
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => Object.assign(state, partial),
      persistCurrentBoardState: vi.fn(async () => true),
      schedulePersistRetry: vi.fn(),
    };
    expect(await returnToBoardAction(args)).toBe(true);
    await Promise.resolve();
    state.linkedSession = createLinkedSession();
    expect(await returnToBoardAction(args)).toBe(false);
    expect(mocks.buildCurrentProjectSnapshot).toHaveBeenCalledTimes(1);
    (resolveSnapshot as ((snapshot: ProjectDataV2) => void) | null)?.(createSnapshot());
    await flushBackgroundCommit();
  });

  it('keeps browse interactive and marks the item unsynced after background failure', async () => {
    const state = createState();
    mocks.buildCurrentProjectSnapshot.mockRejectedValue(new Error('encode failed'));
    const schedulePersistRetry = vi.fn();
    expect(
      await returnToBoardAction({
        get: () => state,
        set: (partial: Partial<TestCanvasState>) => Object.assign(state, partial),
        persistCurrentBoardState: vi.fn(async () => true),
        schedulePersistRetry,
      })
    ).toBe(true);
    await flushBackgroundCommit();
    expect(state.appMode).toBe('artboard-browse');
    expect(state.itemSyncStatuses['item-1']).toMatchObject({
      state: 'unsynced',
      error: 'encode failed',
    });
    expect(schedulePersistRetry).toHaveBeenCalledTimes(1);
  });

  it('uses the zero-change path without starting display or snapshot exports', async () => {
    const state = createState();
    state.canvasEntryRevisionTokens['item-1'] = captureCanvasEntryRevisionToken({
      pendingResizeGeneration: null,
    });

    expect(
      await returnToBoardAction({
        get: () => state,
        set: (partial: Partial<TestCanvasState>) => Object.assign(state, partial),
        persistCurrentBoardState: vi.fn(async () => true),
        schedulePersistRetry: vi.fn(),
      })
    ).toBe(true);

    expect(state.appMode).toBe('artboard-browse');
    expect(mocks.getCanvasFlattenedImageDisplayCanvas).not.toHaveBeenCalled();
    expect(mocks.buildCurrentProjectSnapshot).not.toHaveBeenCalled();
  });
});

describe('storeCanvasNavigation captureLinkedCanvasSnapshotAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildCurrentProjectSnapshot.mockResolvedValue(createSnapshot());
  });

  it('captures the edited canvas without leaving inline artboard editing', async () => {
    const state = createState();
    state.appMode = 'artboard-inline-edit';
    const linkedSession = state.linkedSession;

    const captured = await captureLinkedCanvasSnapshotAction({
      get: () => state,
      set: (partial: Partial<TestCanvasState>) => {
        Object.assign(state, partial);
      },
    });

    expect(captured).toBe(true);
    expect(state.appMode).toBe('artboard-inline-edit');
    expect(state.linkedSession).toEqual(linkedSession);
    expect(state.managedSnapshots['item-1']).toEqual(createSnapshot());
    expect(state.previewUrls['item-1']).toBe('data:image/png;base64,BAUG');
  });
});
