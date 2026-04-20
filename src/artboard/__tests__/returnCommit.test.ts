import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type {
  ArtboardDocumentV1,
  ArtboardItemSyncStatusMap,
  ArtboardLinkedSessionState,
  ArtboardReturnCommitState,
} from '@/artboard/types';

const mocks = vi.hoisted(() => ({
  buildCurrentProjectSnapshot: vi.fn(),
  buildCurrentProjectDirtyTilePayloadSnapshot: vi.fn(async () => ({})),
  saveProjectSnapshotToTarget: vi.fn(async () => {}),
  documentSetDirty: vi.fn(),
}));

vi.mock('@/artboard/projectBridge', () => ({
  buildCurrentProjectSnapshot: mocks.buildCurrentProjectSnapshot,
  buildCurrentProjectDirtyTilePayloadSnapshot: mocks.buildCurrentProjectDirtyTilePayloadSnapshot,
  cloneProjectSnapshot: vi.fn((snapshot: ProjectDataV2) => structuredClone(snapshot)),
  getSnapshotDimensions: vi.fn((snapshot: ProjectDataV2) => ({
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
  })),
  saveProjectSnapshotToTarget: mocks.saveProjectSnapshotToTarget,
}));

vi.mock('@/artboard/perf', () => ({
  finishArtboardFlow: vi.fn(),
  markArtboardFlow: vi.fn(),
  startArtboardPerf: vi.fn(() => vi.fn()),
}));

vi.mock('@/artboard/persistence', () => ({
  isSutuBoardPath: vi.fn((path: string) => path.toLowerCase().endsWith('.sutu')),
}));

vi.mock('@/stores/document', () => ({
  useDocumentStore: {
    getState: vi.fn(() => ({
      setDirty: mocks.documentSetDirty,
    })),
  },
}));

import { startBackgroundReturnCommit } from '@/artboard/returnCommit';
import {
  getCachedDesktopCanvasProjectData,
  resetDesktopManagedSnapshotCache,
} from '@/artboard/snapshotCache';
import type { CachedDesktopCanvasProjectData } from '@/artboard/snapshotCache';

type TestState = {
  appMode: 'canvas-edit' | 'artboard-browse';
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  previewUrls: Record<string, string>;
  persistedPreviewDataUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  managedSnapshots: Record<string, ProjectDataV2>;
  canvasProjectDataCache: Record<string, CachedDesktopCanvasProjectData>;
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, Record<string, Array<{ x: number; y: number }>>>;
  pendingDirtyTilePayloadsByItem: Record<
    string,
    Record<string, Array<{ x: number; y: number; rgbaBytes: number[] }>>
  >;
  itemSyncStatuses: ArtboardItemSyncStatusMap;
  linkedSession: ArtboardLinkedSessionState | null;
  returnCommitState: ArtboardReturnCommitState;
  returnCommitItemId: string | null;
  returnCommitSessionId: string | null;
  returnCommitError: string | null;
};

function createBoard(sourcePath: string | null): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-1',
    title: 'Board',
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    storageKind: 'desktop-file',
    items: [
      {
        id: 'item-1',
        kind: 'canvas',
        name: 'Canvas 1',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          path: sourcePath ?? undefined,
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

function createSnapshot(): ProjectDataV2 {
  return {
    width: 800,
    height: 600,
    dpi: 144,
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
    flattenedPngBytes: [7, 8, 9],
    thumbnailPngBytes: [9, 9, 9],
  };
}

function createLinkedSession(
  boardPath: string,
  sourcePath: string | null
): ArtboardLinkedSessionState {
  return {
    boardId: 'board-1',
    boardPath,
    itemId: 'item-1',
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    selectedItemId: 'item-1',
    storageKind: 'desktop-file',
    sourcePath,
    sourceWebObjectId: null,
    sourceFormat: 'ora',
    isBoardTempPath: false,
  };
}

function createState(boardPath: string, sourcePath: string | null): TestState {
  return {
    appMode: 'artboard-browse',
    currentBoard: createBoard(sourcePath),
    currentBoardPath: boardPath,
    previewUrls: {
      'item-1': 'data:image/png;base64,OLD=',
    },
    persistedPreviewDataUrls: {
      'item-1': 'data:image/png;base64,PERSISTED=',
    },
    displayPreviewCanvases: {},
    managedSnapshots: {},
    canvasProjectDataCache: {},
    dirtyManagedItemIds: {},
    dirtyPreviewItemIds: {},
    pendingDirtyTilesByItem: {},
    pendingDirtyTilePayloadsByItem: {},
    itemSyncStatuses: {},
    linkedSession: createLinkedSession(boardPath, sourcePath),
    returnCommitState: 'building-snapshot',
    returnCommitItemId: 'item-1',
    returnCommitSessionId: 'return_commit_1',
    returnCommitError: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDesktopManagedSnapshotCache();
});

describe('returnCommit managed snapshot routing', () => {
  it('keeps managed snapshot dirty for sutu boards even when a legacy source path exists', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);
    const scheduleDeferredPersist = vi.fn();

    await startBackgroundReturnCommit({
      get: () => state,
      set: (partial) => {
        Object.assign(state, partial);
      },
      runtime: 'tauri',
      boardId: 'board-1',
      itemId: 'item-1',
      linkedSession: createLinkedSession(boardPath, sourcePath),
      returnCommitSessionId: 'return_commit_1',
      pendingResizeSync: null,
      dirtyTileSnapshot: null,
      initialSnapshot: createSnapshot(),
      scheduleDeferredPersist,
    });

    expect(mocks.saveProjectSnapshotToTarget).not.toHaveBeenCalled();
    expect(state.managedSnapshots['item-1']?.width).toBe(800);
    expect(state.managedSnapshots['item-1']?.height).toBe(600);
    expect(state.managedSnapshots['item-1']?.layers[0]?.layerPngBytes).toEqual([1, 2, 3]);
    expect(state.dirtyManagedItemIds).toEqual({ 'item-1': true });
    expect(state.dirtyPreviewItemIds).toEqual({ 'item-1': true });
    expect(scheduleDeferredPersist).toHaveBeenCalledTimes(1);
    expect(state.itemSyncStatuses['item-1']?.state).toBe('unsynced');
    expect(state.returnCommitState).toBe('idle');
    expect(state.linkedSession).toBeNull();
  });

  it('keeps flattened preview bytes while trimming layer PNG bytes for tile-native sutu return commits', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);

    await startBackgroundReturnCommit({
      get: () => state,
      set: (partial) => {
        Object.assign(state, partial);
      },
      runtime: 'tauri',
      boardId: 'board-1',
      itemId: 'item-1',
      linkedSession: createLinkedSession(boardPath, sourcePath),
      returnCommitSessionId: 'return_commit_1',
      pendingResizeSync: null,
      dirtyTileSnapshot: {
        'layer-1': [{ x: 1, y: 2 }],
      },
      initialSnapshot: createSnapshot(),
      scheduleDeferredPersist: vi.fn(),
    });

    expect(state.managedSnapshots['item-1']?.flattenedPngBytes).toEqual([7, 8, 9]);
    expect(state.managedSnapshots['item-1']?.layers[0]?.layerPngBytes).toBeUndefined();
    expect(
      getCachedDesktopCanvasProjectData(boardPath, 'item-1')?.projectData.flattenedPngBytes
    ).toEqual([7, 8, 9]);
    expect(
      getCachedDesktopCanvasProjectData(boardPath, 'item-1')?.projectData.layers[0]?.layerPngBytes
    ).toEqual([1, 2, 3]);
  });

  it('uses slim snapshot options for tile-native sutu return commits without resize sync', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);
    const testWindow = window as Window & {
      __getLayerImageBytes?: () => Promise<number[]>;
      __getThumbnailBytes?: () => Promise<number[]>;
    };
    mocks.buildCurrentProjectSnapshot.mockResolvedValue(createSnapshot());
    testWindow.__getLayerImageBytes = async () => [1];
    testWindow.__getThumbnailBytes = async () => [1];

    try {
      await startBackgroundReturnCommit({
        get: () => state,
        set: (partial) => {
          Object.assign(state, partial);
        },
        runtime: 'tauri',
        boardId: 'board-1',
        itemId: 'item-1',
        linkedSession: createLinkedSession(boardPath, sourcePath),
        returnCommitSessionId: 'return_commit_1',
        pendingResizeSync: null,
        dirtyTileSnapshot: {
          'layer-1': [{ x: 1, y: 2 }],
        },
        scheduleDeferredPersist: vi.fn(),
      });
    } finally {
      delete testWindow.__getLayerImageBytes;
      delete testWindow.__getThumbnailBytes;
    }

    expect(mocks.buildCurrentProjectSnapshot).toHaveBeenCalledWith({
      includeThumbnail: true,
      includeFlattenedImage: true,
      includeLayerPngBytes: false,
    });
    expect(state.managedSnapshots['item-1']?.flattenedPngBytes).toEqual([7, 8, 9]);
    expect(state.managedSnapshots['item-1']?.layers[0]?.layerPngBytes).toBeUndefined();
  });

  it('updates preview optimistically before the desktop snapshot build settles', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);
    const testWindow = window as Window & {
      __getFlattenedImageDisplayCanvas?: () => Promise<HTMLCanvasElement>;
      __getFlattenedImageDisplayUrl?: () => Promise<string>;
      __getFlattenedImage?: () => Promise<string>;
      __getLayerImageBytes?: () => Promise<number[]>;
      __getThumbnailBytes?: () => Promise<number[]>;
    };
    let resolveSnapshot: (snapshot: ProjectDataV2) => void = () => {
      throw new Error('Missing snapshot resolver');
    };
    mocks.buildCurrentProjectSnapshot.mockReturnValue(
      new Promise<ProjectDataV2>((resolve) => {
        resolveSnapshot = resolve;
      })
    );
    const fastPreviewCanvas = document.createElement('canvas');
    fastPreviewCanvas.width = 8;
    fastPreviewCanvas.height = 6;
    testWindow.__getFlattenedImageDisplayCanvas = async () => fastPreviewCanvas;
    testWindow.__getLayerImageBytes = async () => [1];
    testWindow.__getThumbnailBytes = async () => [1];

    try {
      const commitTask = startBackgroundReturnCommit({
        get: () => state,
        set: (partial) => {
          Object.assign(state, partial);
        },
        runtime: 'tauri',
        boardId: 'board-1',
        itemId: 'item-1',
        linkedSession: createLinkedSession(boardPath, sourcePath),
        returnCommitSessionId: 'return_commit_1',
        pendingResizeSync: null,
        dirtyTileSnapshot: {
          'layer-1': [{ x: 1, y: 2 }],
        },
        scheduleDeferredPersist: vi.fn(),
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(state.displayPreviewCanvases['item-1']).toBe(fastPreviewCanvas);
      expect(state.previewUrls['item-1']).toBe('data:image/png;base64,OLD=');
      expect(state.persistedPreviewDataUrls['item-1']).toBe('data:image/png;base64,PERSISTED=');

      resolveSnapshot(createSnapshot());
      await commitTask;

      expect(state.displayPreviewCanvases['item-1']).toBe(fastPreviewCanvas);
      expect(state.previewUrls['item-1']).toBe('data:image/png;base64,BwgJ');
      expect(state.persistedPreviewDataUrls['item-1']).toBe('data:image/png;base64,BwgJ');
    } finally {
      delete testWindow.__getFlattenedImageDisplayCanvas;
      delete testWindow.__getFlattenedImageDisplayUrl;
      delete testWindow.__getFlattenedImage;
      delete testWindow.__getLayerImageBytes;
      delete testWindow.__getThumbnailBytes;
    }
  });

  it('falls back to full snapshot options when resize sync is pending', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);
    const testWindow = window as Window & {
      __getLayerImageBytes?: () => Promise<number[]>;
      __getThumbnailBytes?: () => Promise<number[]>;
    };
    mocks.buildCurrentProjectSnapshot.mockResolvedValue(createSnapshot());
    testWindow.__getLayerImageBytes = async () => [1];
    testWindow.__getThumbnailBytes = async () => [1];

    try {
      await startBackgroundReturnCommit({
        get: () => state,
        set: (partial) => {
          Object.assign(state, partial);
        },
        runtime: 'tauri',
        boardId: 'board-1',
        itemId: 'item-1',
        linkedSession: createLinkedSession(boardPath, sourcePath),
        returnCommitSessionId: 'return_commit_1',
        pendingResizeSync: {
          itemId: 'item-1',
          previousWidth: 640,
          previousHeight: 360,
          nextWidth: 800,
          nextHeight: 600,
          anchor: 'center',
        },
        dirtyTileSnapshot: {
          'layer-1': [{ x: 1, y: 2 }],
        },
        scheduleDeferredPersist: vi.fn(),
      });
    } finally {
      delete testWindow.__getLayerImageBytes;
      delete testWindow.__getThumbnailBytes;
    }

    expect(mocks.buildCurrentProjectSnapshot).toHaveBeenCalledWith({
      includeThumbnail: true,
      includeFlattenedImage: true,
      includeLayerPngBytes: true,
    });
  });

  it('does not clear a newly entered canvas session while an older return commit finishes', async () => {
    const boardPath = 'C:/boards/board.sutu';
    const sourcePath = 'C:/boards/board.artboard/canvases/item-1.ora';
    const state = createState(boardPath, sourcePath);
    const testWindow = window as Window & {
      __getLayerImageBytes?: () => Promise<number[]>;
      __getThumbnailBytes?: () => Promise<number[]>;
    };
    let resolveSnapshot: (snapshot: ProjectDataV2) => void = () => {
      throw new Error('Missing snapshot resolver');
    };
    mocks.buildCurrentProjectSnapshot.mockReturnValue(
      new Promise<ProjectDataV2>((resolve) => {
        resolveSnapshot = resolve;
      })
    );
    testWindow.__getLayerImageBytes = async () => [1];
    testWindow.__getThumbnailBytes = async () => [1];

    const newLinkedSession = createLinkedSession(boardPath, sourcePath);
    try {
      const commitTask = startBackgroundReturnCommit({
        get: () => state,
        set: (partial) => {
          Object.assign(state, partial);
        },
        runtime: 'tauri',
        boardId: 'board-1',
        itemId: 'item-1',
        linkedSession: createLinkedSession(boardPath, sourcePath),
        returnCommitSessionId: 'return_commit_1',
        pendingResizeSync: null,
        dirtyTileSnapshot: null,
        scheduleDeferredPersist: vi.fn(),
      });

      await Promise.resolve();
      state.appMode = 'canvas-edit';
      state.linkedSession = newLinkedSession;

      resolveSnapshot(createSnapshot());
      await commitTask;
    } finally {
      delete testWindow.__getLayerImageBytes;
      delete testWindow.__getThumbnailBytes;
    }

    expect(state.linkedSession).toEqual(newLinkedSession);
    expect(state.returnCommitState).toBe('idle');
    expect(state.returnCommitSessionId).toBeNull();
  });
});
