import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/artboard/canvasEntry', () => ({
  isCanvasHydrationActive: vi.fn(() => true),
  mountCanvasEntryShell: vi.fn(),
  startCanvasHydrationJob: vi.fn(async () => {}),
}));

vi.mock('@/artboard/utils', () => ({
  createId: vi.fn(() => 'canvasHydration_test'),
}));

import {
  isCanvasHydrationActive,
  mountCanvasEntryShell,
  startCanvasHydrationJob,
} from '@/artboard/canvasEntry';
import { activateLinkedCanvasEntry } from '@/artboard/linkedCanvasSession';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
} from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

interface TestState {
  appMode: AppMode;
  managedSnapshots: Record<string, ProjectDataV2>;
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
    managedSnapshots: {},
    linkedSession: null,
    pendingResizeSync: null,
    canvasEntryState: 'idle',
    canvasHydrationSessionId: null,
    canvasHydrationError: null,
  };
}

describe('activateLinkedCanvasEntry', () => {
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
    });

    rafQueue.shift()?.(performance.now());

    expect(startCanvasHydrationJob).not.toHaveBeenCalled();
  });
});
