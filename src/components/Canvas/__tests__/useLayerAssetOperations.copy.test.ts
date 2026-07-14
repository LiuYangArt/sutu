import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useLayerOperations } from '../useLayerOperations';
import type { Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';

function createLayer(id: string): Layer {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
  };
}

describe('useLayerOperations handleCopyActiveLayerImage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype as any, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: vi.fn(),
          putImageData: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          globalCompositeOperation: 'source-over',
        }) as unknown as CanvasRenderingContext2D
    );
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      configurable: true,
      value(callback: BlobCallback, type?: string) {
        callback(new Blob(['copy'], { type: type ?? 'image/png' }));
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('anchors and syncs the active GPU layer before copying pixels', async () => {
    const calls: string[] = [];
    const sourceCanvas = document.createElement('canvas');
    sourceCanvas.width = 4;
    sourceCanvas.height = 4;
    const renderer = {
      getLayer: vi.fn(() => {
        calls.push('read-layer');
        return { canvas: sourceCanvas };
      }),
    } as unknown as LayerRenderer;
    const onBeforeCanvasMutation = vi.fn(() => calls.push('anchor'));
    const syncGpuLayerForHistory = vi.fn(async () => {
      calls.push('sync');
      return true;
    });
    const layer = createLayer('layer-1');

    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: renderer },
        activeLayerId: layer.id,
        layers: [layer],
        width: 4,
        height: 4,
        compositeAndRender: vi.fn(),
        markLayerDirty: vi.fn(),
        syncGpuLayerForHistory,
        onBeforeCanvasMutation,
      })
    );

    await act(async () => {
      await result.current.handleCopyActiveLayerImage();
    });

    expect(onBeforeCanvasMutation).toHaveBeenCalledWith('copy-active-layer');
    expect(syncGpuLayerForHistory).toHaveBeenCalledWith('layer-1');
    expect(calls).toEqual(['anchor', 'sync', 'read-layer']);
  });
});
