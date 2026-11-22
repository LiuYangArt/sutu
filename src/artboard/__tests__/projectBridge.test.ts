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
  buildCurrentProjectSnapshot,
  hydrateProjectLayerImages,
  loadProjectSnapshotIntoDocument,
  mountCanvasLoadingShellIntoDocument,
} from '@/artboard/projectBridge';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { getCanvasLayerImageBytes, getCanvasThumbnailBytes } from '@/stores/fileCanvasExport';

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
    useViewportStore.getState().clearPendingCenterOnNextLayout();
    delete (window as Window & { __loadLayerImages?: unknown }).__loadLayerImages;
    delete (window as Window & { __prepareCanvasSnapshot?: unknown }).__prepareCanvasSnapshot;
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
    delete (window as Window & { __prepareCanvasSnapshot?: unknown }).__prepareCanvasSnapshot;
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
    expect(useViewportStore.getState().pendingCenteringMode).toBe('fit-if-needed');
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

    await Promise.resolve();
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

  it('prepares the canvas snapshot before exporting layer bytes', async () => {
    const order: string[] = [];
    const prepareCanvasSnapshot = vi.fn(async () => {
      order.push('prepare');
    });
    (
      window as Window & { __prepareCanvasSnapshot?: typeof prepareCanvasSnapshot }
    ).__prepareCanvasSnapshot = prepareCanvasSnapshot;
    vi.mocked(getCanvasLayerImageBytes).mockImplementation(async () => {
      order.push('layer');
      return [1, 2, 3, 4];
    });
    vi.mocked(getCanvasThumbnailBytes).mockImplementation(async () => {
      order.push('thumbnail');
      return [5, 6, 7];
    });

    useDocumentStore.setState({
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
          opacity: 100,
          blendMode: 'normal',
          isBackground: false,
        },
      ],
      activeLayerId: 'layer_a',
      selectedLayerIds: ['layer_a'],
      layerSelectionAnchorId: 'layer_a',
    });

    const snapshot = await buildCurrentProjectSnapshot({
      includeThumbnail: true,
      includeFlattenedImage: false,
    });

    expect(prepareCanvasSnapshot).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['prepare', 'layer', 'thumbnail']);
    expect(snapshot.layers[0]?.layerPngBytes).toEqual([1, 2, 3, 4]);
    expect(snapshot.thumbnailPngBytes).toEqual([5, 6, 7]);
  });

  it('#1 exports fresh layer pixels on every snapshot even when nothing bumped a revision', async () => {
    // GPU stroke commits change layer pixels without bumping the CPU->GPU layer revision,
    // so every snapshot must read the current pixels instead of reusing earlier bytes.
    vi.mocked(getCanvasThumbnailBytes).mockResolvedValue([5, 6, 7]);
    useDocumentStore.setState({
      width: 640,
      height: 360,
      dpi: 72,
      layers: [
        {
          id: 'layer_bg',
          name: 'Background',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: true,
        },
      ],
      activeLayerId: 'layer_bg',
      selectedLayerIds: ['layer_bg'],
      layerSelectionAnchorId: 'layer_bg',
    });

    vi.mocked(getCanvasLayerImageBytes).mockResolvedValueOnce([1, 1, 1]);
    const first = await buildCurrentProjectSnapshot({ includeThumbnail: true });
    vi.mocked(getCanvasLayerImageBytes).mockResolvedValueOnce([2, 2, 2]);
    const second = await buildCurrentProjectSnapshot({ includeThumbnail: true });

    expect(first.layers[0]?.layerPngBytes).toEqual([1, 1, 1]);
    expect(second.layers[0]?.layerPngBytes).toEqual([2, 2, 2]);
  });

  it('reads layers through readLayerPng after preparing the canvas', async () => {
    const order: string[] = [];
    (window as Window & { __prepareCanvasSnapshot?: () => Promise<void> }).__prepareCanvasSnapshot =
      async () => {
        order.push('prepare');
      };
    vi.mocked(getCanvasThumbnailBytes).mockResolvedValue([5, 6, 7]);
    vi.mocked(getCanvasLayerImageBytes).mockClear();
    useDocumentStore.setState({
      width: 640,
      height: 360,
      dpi: 72,
      layers: [
        {
          id: 'layer_bg',
          name: 'Background',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: true,
        },
      ],
    });
    const reused = Uint8Array.from([9, 9]);

    const snapshot = await buildCurrentProjectSnapshot({
      includeThumbnail: true,
      readLayerPng: async (layerId) => {
        order.push(`read:${layerId}`);
        return reused;
      },
    });

    expect(order).toEqual(['prepare', 'read:layer_bg']);
    expect(getCanvasLayerImageBytes).not.toHaveBeenCalled();
    expect(snapshot.layers[0]?.layerPngBytes).toBe(reused);
  });

  it('can build shell-only snapshots without layer png bytes', async () => {
    const prepareCanvasSnapshot = vi.fn(async () => {});
    (
      window as Window & { __prepareCanvasSnapshot?: typeof prepareCanvasSnapshot }
    ).__prepareCanvasSnapshot = prepareCanvasSnapshot;
    vi.mocked(getCanvasLayerImageBytes).mockImplementation(async () => {
      throw new Error('layer bytes should not be requested');
    });
    vi.mocked(getCanvasThumbnailBytes).mockImplementation(async () => [5, 6, 7]);

    useDocumentStore.setState({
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
          opacity: 100,
          blendMode: 'normal',
          isBackground: false,
        },
      ],
      activeLayerId: 'layer_a',
      selectedLayerIds: ['layer_a'],
      layerSelectionAnchorId: 'layer_a',
    });

    const snapshot = await buildCurrentProjectSnapshot({
      includeThumbnail: true,
      includeFlattenedImage: false,
      includeLayerPngBytes: false,
    });

    expect(prepareCanvasSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.layers[0]?.layerPngBytes).toBeUndefined();
    expect(snapshot.thumbnailPngBytes).toEqual([5, 6, 7]);
  });

  it('passes direct raster transport payloads through hydration when provided', async () => {
    const snapshot = createSnapshot();
    const loadLayerImages = vi.fn(async () => {});
    const rasterPayloads = [
      {
        id: 'layer_a',
        rgbaBytes: [1, 2, 3, 4],
        rgbaWidth: 1,
        rgbaHeight: 1,
        rgbaCodec: 'raw_rgba' as const,
        offsetX: 9,
        offsetY: 11,
      },
    ];

    const promise = loadProjectSnapshotIntoDocument(snapshot, {
      filePath: 'C:/boards/canvas.ora',
      fileFormat: 'ora',
      markDirty: false,
      layerImagePayloads: rasterPayloads,
      benchmarkSessionId: 'bench_transport',
    });

    await Promise.resolve();
    flushAnimationFrames(rafQueue);
    await Promise.resolve();
    flushAnimationFrames(rafQueue);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60);

    (window as Window & { __loadLayerImages?: typeof loadLayerImages }).__loadLayerImages =
      loadLayerImages;
    window.dispatchEvent(new Event('sutu:layer-image-loader-ready'));
    await promise;

    expect(loadLayerImages).toHaveBeenCalledWith(rasterPayloads, 'bench_transport');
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
