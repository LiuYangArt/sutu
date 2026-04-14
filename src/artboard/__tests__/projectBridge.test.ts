import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/platform/adapter', () => ({
  invoke: vi.fn(),
  getRuntimeAdapterKind: vi.fn(() => 'web'),
  writeFile: vi.fn(),
}));

vi.mock('@/platform/formats/service', () => ({
  saveProjectToBytes: vi.fn(),
}));

vi.mock('@/stores/fileCanvasExport', () => ({
  getCanvasFlattenedImageBytes: vi.fn(),
  getCanvasLayerImageBytes: vi.fn(),
  getCanvasThumbnailBytes: vi.fn(),
}));

import {
  hydrateProjectLayerImages,
  loadProjectSnapshotIntoDocument,
  mountCanvasLoadingShellIntoDocument,
} from '@/artboard/projectBridge';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { useDocumentStore } from '@/stores/document';

function flushAnimationFrames(queue: FrameRequestCallback[]): void {
  const callbacks = queue.splice(0, queue.length);
  for (const callback of callbacks) {
    callback(performance.now());
  }
}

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
        isBackground: false,
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: [1, 2, 3, 4],
      },
    ],
  };
}

describe('projectBridge loadProjectSnapshotIntoDocument', () => {
  const rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    useDocumentStore.getState().reset();
    delete (window as Window & { __loadLayerImages?: unknown }).__loadLayerImages;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rafQueue.length = 0;
    delete (window as Window & { __loadLayerImages?: unknown }).__loadLayerImages;
    useDocumentStore.getState().reset();
  });

  it('mounts a loading shell before project data arrives', () => {
    mountCanvasLoadingShellIntoDocument({
      width: 800,
      height: 600,
      dpi: 72,
      filePath: 'C:/boards/canvas.ora',
      fileFormat: 'ora',
    });

    const state = useDocumentStore.getState();
    expect(state.width).toBe(800);
    expect(state.height).toBe(600);
    expect(state.filePath).toBe('C:/boards/canvas.ora');
    expect(state.layers.map((layer) => layer.id)).toEqual(['__artboard_loading_shell__']);
  });

  it('waits for deferred layer loader ready event before drawing restored layers', async () => {
    const snapshot = createSnapshot();
    const loadLayerImages = vi.fn(async () => {});

    const promise = loadProjectSnapshotIntoDocument(snapshot, {
      filePath: 'C:/boards/canvas.ora',
      fileFormat: 'ora',
      markDirty: false,
    });

    await Promise.resolve();
    expect(useDocumentStore.getState().layers.map((layer) => layer.id)).toEqual(['layer_a']);

    flushAnimationFrames(rafQueue);
    await Promise.resolve();
    flushAnimationFrames(rafQueue);
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(60);
    expect(loadLayerImages).not.toHaveBeenCalled();

    (window as Window & { __loadLayerImages?: typeof loadLayerImages }).__loadLayerImages =
      loadLayerImages;
    window.dispatchEvent(new Event('sutu:layer-image-loader-ready'));
    await promise;

    expect(loadLayerImages).toHaveBeenCalledWith(
      [
        {
          id: 'layer_a',
          imageData: undefined,
          pngBytes: [1, 2, 3, 4],
          offsetX: 0,
          offsetY: 0,
        },
      ],
      undefined
    );
    expect(useDocumentStore.getState().filePath).toBe('C:/boards/canvas.ora');
  });

  it('skips hydration when the session is cancelled before loader work starts', async () => {
    const snapshot = createSnapshot();

    const result = await hydrateProjectLayerImages(snapshot, {
      shouldContinue: () => false,
    });

    expect(result).toBe('skipped');
    expect(rafQueue).toHaveLength(0);
  });
});
