import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
vi.mock('@/utils/layerThumbnail', () => ({
  renderLayerThumbnail: vi.fn(() => 'thumb'),
}));
import { useLayerOperations } from '../useLayerOperations';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import type { LayerRenderer } from '@/utils/layerRenderer';

function resetDocumentState(): void {
  useDocumentStore.setState({
    width: 100,
    height: 100,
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
}

function createLayer(id: string): Layer {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    isBackground: id === 'layer_bg',
  };
}

describe('useLayerOperations.handleResizeCanvas', () => {
  beforeEach(() => {
    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    resetDocumentState();
  });

  it('syncs GPU content before scale-content resize and invalidates layers before repaint', async () => {
    const layers = [createLayer('layer_bg'), createLayer('layer_ink')];
    useDocumentStore.setState({
      layers,
      activeLayerId: layers[1]!.id,
      selectedLayerIds: [layers[1]!.id],
      layerSelectionAnchorId: layers[1]!.id,
    });

    const calls: string[] = [];
    const layerCanvas = document.createElement('canvas');
    const renderer = {
      getLayerImageData: vi.fn((layerId: string) => {
        calls.push(`snapshot:${layerId}`);
        return new ImageData(100, 100);
      }),
      resizeWithOptions: vi.fn(() => {
        calls.push('resize');
      }),
      getLayer: vi.fn(() => ({ canvas: layerCanvas })),
    } as unknown as LayerRenderer;
    const syncGpuLayerForHistory = vi.fn(async (layerId: string) => {
      calls.push(`sync:${layerId}`);
      return true;
    });
    const markLayerDirty = vi.fn((layerIds?: string | string[]) => {
      calls.push(`dirty:${Array.isArray(layerIds) ? layerIds.join(',') : (layerIds ?? 'all')}`);
    });
    const compositeAndRender = vi.fn(() => {
      calls.push('render');
    });
    const resizeGpuCanvasAndUploadLayers = vi.fn(
      (nextWidth: number, nextHeight: number, layerIds: string[]) => {
        calls.push(`gpuResize:${nextWidth}x${nextHeight}:${layerIds.join(',')}`);
      }
    );
    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: renderer },
        activeLayerId: layers[1]!.id,
        layers,
        width: 100,
        height: 100,
        compositeAndRender,
        markLayerDirty,
        syncGpuLayerForHistory,
        resizeGpuCanvasAndUploadLayers,
      })
    );

    act(() => {
      result.current.handleResizeCanvas({
        width: 200,
        height: 200,
        anchor: 'center',
        scaleContent: true,
        extensionColor: 'transparent',
        resampleMode: 'bilinear',
      });
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(renderer.resizeWithOptions).toHaveBeenCalledTimes(1);

    expect(syncGpuLayerForHistory).toHaveBeenCalledTimes(2);
    expect(renderer.resizeWithOptions).toHaveBeenCalledWith({
      width: 200,
      height: 200,
      anchor: 'center',
      scaleContent: true,
      extensionColor: 'transparent',
      resampleMode: 'bilinear',
    });
    expect(markLayerDirty).toHaveBeenCalledWith(['layer_bg', 'layer_ink']);
    expect(resizeGpuCanvasAndUploadLayers).toHaveBeenCalledWith(200, 200, [
      'layer_bg',
      'layer_ink',
    ]);
    expect(compositeAndRender).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      'sync:layer_bg',
      'sync:layer_ink',
      'snapshot:layer_bg',
      'snapshot:layer_ink',
      'resize',
      'dirty:layer_bg,layer_ink',
      'gpuResize:200x200:layer_bg,layer_ink',
      'render',
    ]);
  });

  it('calls the mutation hook before canvas resize so floating move can anchor', async () => {
    const layers = [createLayer('layer_bg'), createLayer('layer_ink')];
    useDocumentStore.setState({
      layers,
      activeLayerId: layers[1]!.id,
      selectedLayerIds: [layers[1]!.id],
      layerSelectionAnchorId: layers[1]!.id,
    });
    const calls: string[] = [];
    const renderer = {
      getLayerImageData: vi.fn(() => new ImageData(100, 100)),
      resizeWithOptions: vi.fn(() => calls.push('resize')),
      getLayer: vi.fn(() => ({ canvas: document.createElement('canvas') })),
    } as unknown as LayerRenderer;
    const onBeforeCanvasMutation = vi.fn(() => calls.push('anchor'));

    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: renderer },
        activeLayerId: layers[1]!.id,
        layers,
        width: 100,
        height: 100,
        compositeAndRender: vi.fn(),
        markLayerDirty: vi.fn(),
        onBeforeCanvasMutation,
      })
    );

    act(() => {
      result.current.handleResizeCanvas({
        width: 120,
        height: 120,
        anchor: 'center',
        scaleContent: false,
        extensionColor: 'transparent',
        resampleMode: 'nearest',
      });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls).toEqual(['anchor', 'resize']);
  });
});
