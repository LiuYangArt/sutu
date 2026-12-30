import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
vi.mock('@/utils/layerThumbnail', () => ({
  renderLayerThumbnail: vi.fn(() => null),
}));
import { useLayerOperations } from '../useLayerOperations';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import type { LayerRenderer } from '@/utils/layerRenderer';

function createSolidImageData(
  width: number,
  height: number,
  rgba: [number, number, number, number]
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return new ImageData(data, width, height);
}

function createLayer(id: string): Layer {
  return {
    id,
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    isBackground: false,
  };
}

describe('useLayerOperations.downgradeCapturedStrokeHistoryToCpu', () => {
  beforeEach(() => {
    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    useDocumentStore.setState({
      width: 4,
      height: 4,
      dpi: 72,
      backgroundFillColor: '#ffffff',
      pendingHistoryLayerAdds: [],
      filePath: null,
      fileFormat: null,
      isDirty: false,
      layers: [],
      activeLayerId: null,
      selectedLayerIds: [],
      layerSelectionAnchorId: null,
    });
  });

  it('owns only the clipped region and restores it at the original offset across undo and redo', async () => {
    const layer = createLayer('layer_1');
    useDocumentStore.setState({ layers: [layer], activeLayerId: layer.id });
    const before = createSolidImageData(2, 3, [10, 40, 200, 255]);
    const after = createSolidImageData(2, 3, [220, 20, 60, 255]);
    const read = vi.fn().mockReturnValueOnce(before).mockReturnValueOnce(after);
    const write = vi.fn();
    const renderer = {
      getLayerImageData: read,
      setLayerImageData: write,
      getLayer: () => ({ canvas: document.createElement('canvas') }),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: renderer },
        activeLayerId: layer.id,
        layers: [layer],
        width: 10000,
        height: 10000,
        compositeAndRender: vi.fn(),
        markLayerDirty: vi.fn(),
        gpuHistoryEnabled: true,
        beginGpuStrokeHistory: async () => ({ entryId: 'edge', snapshotMode: 'gpu' }),
      })
    );
    const region = { x: 9998, y: 5000, width: 2, height: 3 };
    await act(async () => {
      await result.current.captureBeforeImage();
      await result.current.downgradeCapturedStrokeHistoryToCpu(layer.id, 'edge', {
        left: 9998.2,
        top: 5000.1,
        right: 11320,
        bottom: 5002.9,
      });
      result.current.saveStrokeToHistory();
    });
    const entry = useHistoryStore.getState().undoStack[0];
    expect(entry?.type === 'stroke' && entry.beforeImage).toBe(before);
    expect(read).toHaveBeenCalledWith(layer.id, region);
    await act(async () => {
      result.current.handleUndo();
    });
    await waitFor(() => expect(write).toHaveBeenCalledWith(layer.id, before, 9998, 5000));
    expect(read).toHaveBeenNthCalledWith(2, layer.id, region);
    await act(async () => {
      result.current.handleRedo();
    });
    await waitFor(() => expect(write).toHaveBeenCalledWith(layer.id, after, 9998, 5000));
  });

  it('downgrades an active GPU stroke capture to CPU and restores pixels across undo and redo', async () => {
    const layer = createLayer('layer_1');
    useDocumentStore.setState({
      layers: [layer],
      activeLayerId: layer.id,
      selectedLayerIds: [layer.id],
      layerSelectionAnchorId: layer.id,
    });

    // Simulate GPU pending tiles before the giant stroke:
    // CPU starts stale (white), while GPU holds pre-stroke blue pixels.
    let cpuPixels = createSolidImageData(4, 4, [255, 255, 255, 255]);
    let gpuPixels = createSolidImageData(4, 4, [10, 40, 200, 255]);
    let hasPendingGpuSync = true;

    const syncGpuLayerForHistory = vi.fn(async (layerId: string) => {
      if (layerId !== layer.id || !hasPendingGpuSync) return false;
      cpuPixels = new ImageData(new Uint8ClampedArray(gpuPixels.data), 4, 4);
      hasPendingGpuSync = false;
      return true;
    });

    const renderer = {
      getLayerImageData: vi.fn(() => new ImageData(new Uint8ClampedArray(cpuPixels.data), 4, 4)),
      setLayerImageData: vi.fn((_layerId: string, next: ImageData) => {
        cpuPixels = new ImageData(new Uint8ClampedArray(next.data), 4, 4);
        gpuPixels = new ImageData(new Uint8ClampedArray(next.data), 4, 4);
        hasPendingGpuSync = false;
      }),
      getLayer: vi.fn(() => ({ canvas: document.createElement('canvas') })),
    } as unknown as LayerRenderer;

    const beginGpuStrokeHistory = vi.fn(async () => ({
      entryId: 'gpu-giant-stroke-1',
      snapshotMode: 'gpu' as const,
    }));
    const applyGpuStrokeHistory = vi.fn(async () => false);
    const compositeAndRender = vi.fn();
    const markLayerDirty = vi.fn();

    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: renderer },
        activeLayerId: layer.id,
        layers: [layer],
        width: 4,
        height: 4,
        compositeAndRender,
        markLayerDirty,
        syncGpuLayerForHistory,
        gpuHistoryEnabled: true,
        beginGpuStrokeHistory,
        applyGpuStrokeHistory,
      })
    );

    // 1. Pointerdown begins in GPU snapshotMode (without capturing CPU beforeImage yet).
    await act(async () => {
      await result.current.captureBeforeImage();
    });
    expect(result.current.getCapturedStrokeHistoryMeta()).toEqual({
      layerId: layer.id,
      entryId: 'gpu-giant-stroke-1',
      snapshotMode: 'gpu',
    });

    // 2. At commit time, stroke exceeds 256 MB GPU history budget -> online downgrade to CPU.
    let downgraded = false;
    await act(async () => {
      downgraded = await result.current.downgradeCapturedStrokeHistoryToCpu(
        layer.id,
        'gpu-giant-stroke-1'
      );
    });
    expect(downgraded).toBe(true);
    expect(syncGpuLayerForHistory).toHaveBeenCalledTimes(1);
    expect(result.current.getCapturedStrokeHistoryMeta()).toEqual({
      layerId: layer.id,
      entryId: 'gpu-giant-stroke-1',
      snapshotMode: 'cpu',
    });

    // 3. Giant 5000px stroke commits to GPU (crimson pixels, pending GPU->CPU readback).
    gpuPixels = createSolidImageData(4, 4, [220, 20, 60, 255]);
    hasPendingGpuSync = true;

    act(() => {
      result.current.saveStrokeToHistory();
    });

    const undoStack = useHistoryStore.getState().undoStack;
    expect(undoStack).toHaveLength(1);
    expect(undoStack[0]).toMatchObject({
      type: 'stroke',
      layerId: layer.id,
      entryId: 'gpu-giant-stroke-1',
      snapshotMode: 'cpu',
    });

    // 4. Undo syncs giant stroke GPU tiles to CPU for redo, then restores pre-stroke blue pixels.
    await act(async () => {
      result.current.handleUndo();
    });
    await waitFor(() => {
      expect(Array.from(cpuPixels.data.slice(0, 4))).toEqual([10, 40, 200, 255]);
    });
    expect(applyGpuStrokeHistory).not.toHaveBeenCalled();

    // 5. Redo restores the giant 5000px stroke crimson pixels exactly.
    await act(async () => {
      result.current.handleRedo();
    });
    await waitFor(() => {
      expect(Array.from(cpuPixels.data.slice(0, 4))).toEqual([220, 20, 60, 255]);
    });
  });
});
