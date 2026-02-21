import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useFreeTransformTool } from '../useFreeTransformTool';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import type { LayerRenderer } from '@/utils/layerRenderer';

type MockedCanvasContext = CanvasRenderingContext2D | GPUCanvasContext | null;

function createImage(): ImageData {
  const image = new ImageData(8, 8);
  const i = (3 * image.width + 3) * 4;
  image.data[i] = 255;
  image.data[i + 1] = 128;
  image.data[i + 2] = 64;
  image.data[i + 3] = 255;
  return image;
}

function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: '2d',
  options?: CanvasRenderingContext2DSettings
): CanvasRenderingContext2D | null;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: 'webgpu',
  options?: GPUCanvasConfiguration
): GPUCanvasContext | null;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: string,
  options?: unknown
): MockedCanvasContext;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: string,
  options?: unknown
): MockedCanvasContext {
  void options;
  void contextId;
  if (contextId !== '2d') return null;
  return {
    putImageData: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(),
    restore: vi.fn(),
    getImageData: vi.fn(() => new ImageData(Math.max(1, this.width), Math.max(1, this.height))),
  } as unknown as CanvasRenderingContext2D;
}

describe('useFreeTransformTool', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      mockCanvasGetContext as typeof HTMLCanvasElement.prototype.getContext
    );

    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    useDocumentStore.setState({
      width: 8,
      height: 8,
      layers: [
        {
          id: 'layer-1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: false,
        },
      ],
      activeLayerId: 'layer-1',
      selectedLayerIds: ['layer-1'],
      layerSelectionAnchorId: 'layer-1',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains local undo/redo without polluting document history before commit', async () => {
    const image = createImage();
    let currentImage = image;
    const setTool = vi.fn();
    const compositeAndRender = vi.fn();
    const markLayerDirty = vi.fn();
    const updateThumbnail = vi.fn();
    const renderer = {
      getLayerImageData: vi.fn(() => currentImage),
      setLayerImageData: vi.fn((_id: string, nextImage: ImageData) => {
        currentImage = nextImage;
      }),
    };
    const layerRendererRef = { current: renderer as unknown as LayerRenderer };

    const { result } = renderHook(() =>
      useFreeTransformTool({
        currentTool: 'brush',
        setTool,
        activeLayerId: 'layer-1',
        selectedLayerIds: ['layer-1'],
        layers: useDocumentStore.getState().layers,
        width: 8,
        height: 8,
        scale: 1,
        layerRendererRef,
        gpuDisplayActive: true,
        compositeAndRender,
        markLayerDirty,
        updateThumbnail,
      })
    );

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 2, y: 2 });
      result.current.handleLocalUndo();
      result.current.handleLocalRedo();
    });

    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(result.current.isActive).toBe(true);

    let committed = false;

    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });

    expect(committed).toBe(true);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().undoStack[0]?.type).toBe('transform');
  });
});
