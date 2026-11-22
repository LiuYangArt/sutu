import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/artboard/canvasEntry', () => ({
  isCanvasHydrationActive: vi.fn(() => true),
  mountCanvasEntryShell: vi.fn(),
  startCanvasHydrationJob: vi.fn(async () => {}),
}));

vi.mock('@/artboard/projectBridge', () => ({
  mountProjectShellIntoDocument: vi.fn(),
}));

vi.mock('@/artboard/perf', () => ({
  startArtboardPerf: vi.fn(() => vi.fn()),
}));

vi.mock('@/artboard/utils', () => ({
  createId: vi.fn(() => 'canvasHydration_test'),
}));

import {
  isCanvasHydrationActive,
  mountCanvasEntryShell,
  startCanvasHydrationJob,
} from '@/artboard/canvasEntry';
import { mountProjectShellIntoDocument } from '@/artboard/projectBridge';
import { activateLinkedCanvasEntry } from '@/artboard/linkedCanvasSession';
import {
  establishResidentCanvasSession,
  resetResidentCanvasSessionForTests,
} from '@/artboard/residentCanvasSession';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
} from '@/artboard/types';

interface TestState {
  appMode: AppMode;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
}

function createItem(): ArtboardItemV1 {
  return {
    id: 'item-1',
    kind: 'canvas',
    name: 'Canvas 1',
    source: {
      ownership: 'managed',
      runtime: 'desktop-file',
      format: 'ora',
      path: 'C:/boards/canvas-1.ora',
    },
    documentSize: {
      width: 640,
      height: 360,
      dpi: 72,
    },
    transform: {
      x: 0,
      y: 0,
      scale: 1,
    },
    preview: {
      cacheKey: 'preview-1',
      width: 320,
      height: 180,
      updatedAtMs: 1,
      sourceVersion: 'v1',
    },
  };
}

function createLinkedSession(): ArtboardLinkedSessionState {
  return {
    boardId: 'board-1',
    boardPath: 'C:/boards/board.sutu',
    itemId: 'item-1',
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    selectedItemId: 'item-1',
    storageKind: 'desktop-file',
    sourcePath: 'C:/boards/canvas-1.ora',
    sourceWebObjectId: null,
    sourceFormat: 'ora',
    isBoardTempPath: false,
  };
}

function createState(): TestState {
  return {
    appMode: 'artboard-browse',
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
  };
}

describe('activateLinkedCanvasEntry', () => {
  beforeEach(() => {
    resetResidentCanvasSessionForTests();
  });
  const rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rafQueue.length = 0;
  });

  it('defers canvas hydration until the next animation frame', () => {
    let state = createState();

    const get = () => state;
    const set = (partial: Partial<TestState>) => {
      state = { ...state, ...partial };
    };

    activateLinkedCanvasEntry({
      get,
      set,
      item: createItem(),
      linkedSession: createLinkedSession(),
      sourcePath: 'C:/boards/canvas-1.ora',
      resolveProjectData: vi.fn(),
      contentVersion: 5,
    });

    expect(mountCanvasEntryShell).toHaveBeenCalledTimes(1);
    expect(startCanvasHydrationJob).not.toHaveBeenCalled();
    expect(state.appMode).toBe('artboard-inline-edit');
    expect(state.canvasEntryState).toBe('shell-ready');
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()?.(performance.now());

    expect(startCanvasHydrationJob).toHaveBeenCalledTimes(1);
  });

  it('skips deferred hydration when the session is no longer active', () => {
    vi.mocked(isCanvasHydrationActive).mockReturnValue(false);

    let state = createState();

    activateLinkedCanvasEntry({
      get: () => state,
      set: (partial) => {
        state = { ...state, ...partial };
      },
      item: createItem(),
      linkedSession: createLinkedSession(),
      sourcePath: 'C:/boards/canvas-1.ora',
      resolveProjectData: vi.fn(),
      contentVersion: 5,
    });

    rafQueue.shift()?.(performance.now());

    expect(startCanvasHydrationJob).not.toHaveBeenCalled();
  });

  it('mounts the cached project shell immediately when warm project data is available', () => {
    let state = createState();
    const item = createItem();

    activateLinkedCanvasEntry({
      get: () => state,
      set: (partial) => {
        state = { ...state, ...partial };
      },
      item,
      linkedSession: createLinkedSession(),
      sourcePath: 'C:/boards/canvas-1.ora',
      initialProjectData: {
        projectData: {
          width: 640,
          height: 360,
          dpi: 72,
          layers: [],
        },
        projectFilePath: 'C:/boards/canvas-1.ora',
        sourceKind: 'memory',
        cacheState: 'warm',
        cacheSource: 'store-canvas-project',
        layerImagePayloads: [],
      },
      resolveProjectData: vi.fn(),
      contentVersion: 5,
    });

    expect(mountCanvasEntryShell).not.toHaveBeenCalled();
    expect(mountProjectShellIntoDocument).toHaveBeenCalledTimes(1);
    expect(state.canvasEntryState).toBe('hydrating-layers');
    expect(rafQueue).toHaveLength(1);
  });

  it('re-enters the same resident canvas without shell mount or layer hydration', () => {
    establishResidentCanvasSession({
      boardId: 'board-1',
      itemId: 'item-1',
      documentRevision: 'revision-1',
      contentVersion: 5,
    });
    let state = createState();
    const onHydrationSettled = vi.fn();

    activateLinkedCanvasEntry({
      get: () => state,
      set: (partial) => {
        state = { ...state, ...partial };
      },
      item: createItem(),
      linkedSession: createLinkedSession(),
      sourcePath: 'C:/boards/canvas-1.ora',
      resolveProjectData: vi.fn(),
      contentVersion: 5,
      onHydrationSettled,
    });

    expect(mountCanvasEntryShell).not.toHaveBeenCalled();
    expect(mountProjectShellIntoDocument).not.toHaveBeenCalled();
    expect(startCanvasHydrationJob).not.toHaveBeenCalled();
    expect(state.canvasEntryState).toBe('ready');
    expect(onHydrationSettled).toHaveBeenCalledTimes(1);
  });

  it('mounts again when the resident canvas holds an older content version', () => {
    establishResidentCanvasSession({
      boardId: 'board-1',
      itemId: 'item-1',
      documentRevision: 'revision-1',
      contentVersion: 4,
    });
    let state = createState();

    activateLinkedCanvasEntry({
      get: () => state,
      set: (partial) => {
        state = { ...state, ...partial };
      },
      item: createItem(),
      linkedSession: createLinkedSession(),
      sourcePath: 'C:/boards/canvas-1.ora',
      resolveProjectData: vi.fn(),
      contentVersion: 5,
    });

    expect(mountCanvasEntryShell).toHaveBeenCalledTimes(1);
    expect(state.canvasEntryState).toBe('shell-ready');
  });
});
