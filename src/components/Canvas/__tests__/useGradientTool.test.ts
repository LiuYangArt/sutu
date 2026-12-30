import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useGradientTool } from '../useGradientTool';
import type { Layer } from '@/stores/document';
import { useToolStore } from '@/stores/tool';
import { useGradientStore } from '@/stores/gradient';
import { useSelectionStore } from '@/stores/selection';
import type { LayerRenderer } from '@/utils/layerRenderer';

type GradientPreviewPayload = {
  previewLayerCanvas?: HTMLCanvasElement | null;
  guide?: { start: { x: number; y: number }; end: { x: number; y: number }; showAnchor: boolean };
};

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

function createMockLayerRenderer(): LayerRenderer {
  return {
    getLayerImageData: vi.fn(() => new ImageData(new Uint8ClampedArray(16), 2, 2)),
  } as unknown as LayerRenderer;
}

function getFirstPreviewPayload(
  renderPreview: ReturnType<typeof vi.fn>
): GradientPreviewPayload | undefined {
  return renderPreview.mock.calls[0]?.[0] as GradientPreviewPayload | undefined;
}

describe('useGradientTool', () => {
  const rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    useToolStore.setState({ currentTool: 'gradient' });
    useGradientStore.setState((state) => ({
      settings: {
        ...state.settings,
        shape: 'linear',
        blendMode: 'normal',
        opacity: 1,
        reverse: false,
        dither: false,
        transparency: true,
      },
    }));
    useSelectionStore.getState().deselectAll();

    vi.spyOn(HTMLCanvasElement.prototype as any, 'getContext').mockImplementation(function () {
      return {
        putImageData: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D;
    });

    rafQueue.length = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function flushNextFrame(): void {
    const cb = rafQueue.shift();
    if (!cb) return;
    cb(16);
  }

  it('renders guide-only preview on pointer down before drag', () => {
    const layer = createLayer('layer_anchor');
    const renderer = createMockLayerRenderer();
    const renderPreview = vi.fn();

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
        renderPreview,
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(1, 1, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      flushNextFrame();
    });

    expect(renderPreview).toHaveBeenCalledTimes(1);
    const payload = getFirstPreviewPayload(renderPreview);
    expect(payload?.previewLayerCanvas).toBeUndefined();
    expect(payload?.guide?.showAnchor).toBe(true);
    expect(payload?.guide?.start).toEqual({ x: 1, y: 1 });
    expect(payload?.guide?.end).toEqual({ x: 1, y: 1 });
  });

  it('handles drag session and commits on pointer up', async () => {
    const layer = createLayer('layer_a');
    const renderer = createMockLayerRenderer();

    const applyGradientToActiveLayer = vi.fn(async (_params: unknown) => true);
    const renderPreview = vi.fn();
    const clearPreview = vi.fn();

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        renderPreview,
        clearPreview,
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
    });

    expect(rafQueue.length).toBe(1);

    act(() => {
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
    });

    act(() => {
      flushNextFrame();
    });

    expect(renderPreview).toHaveBeenCalledTimes(1);
    const previewPayload = getFirstPreviewPayload(renderPreview);
    expect(previewPayload?.previewLayerCanvas).toBeInstanceOf(HTMLCanvasElement);
    expect(previewPayload?.guide?.showAnchor).toBe(true);
    expect(previewPayload?.guide?.start).toEqual({ x: 0, y: 0 });
    expect(previewPayload?.guide?.end).toEqual({ x: 2, y: 0 });

    await act(async () => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    expect(applyGradientToActiveLayer).toHaveBeenCalledTimes(1);
    expect(clearPreview).toHaveBeenCalled();
  });

  it('uses gpu preview and gpu commit path when enabled', async () => {
    const layer = createLayer('layer_gpu');
    const renderer = createMockLayerRenderer();
    const renderPreview = vi.fn();
    const renderGpuPreview = vi.fn();
    const clearGpuPreview = vi.fn();
    const applyGpuGradientToActiveLayer = vi.fn(async (_params: unknown) => true);

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
        applyGpuGradientToActiveLayer,
        useGpuGradientPath: true,
        renderGpuPreview,
        clearGpuPreview,
        renderPreview,
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
      flushNextFrame();
    });

    expect(renderGpuPreview).toHaveBeenCalledTimes(1);
    const gpuPayload = renderGpuPreview.mock.calls[0]?.[0] as
      | { layerId: string; dirtyRect: { left: number; top: number; right: number; bottom: number } }
      | undefined;
    expect(gpuPayload?.layerId).toBe(layer.id);
    expect(gpuPayload?.dirtyRect).toEqual({ left: 0, top: 0, right: 2, bottom: 2 });

    const previewPayload = getFirstPreviewPayload(renderPreview);
    expect(previewPayload?.previewLayerCanvas).toBeUndefined();
    expect(previewPayload?.guide?.start).toEqual({ x: 0, y: 0 });
    expect(previewPayload?.guide?.end).toEqual({ x: 2, y: 0 });

    await act(async () => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    expect(applyGpuGradientToActiveLayer).toHaveBeenCalledTimes(1);
    expect(clearGpuPreview).not.toHaveBeenCalled();
  });

  it('keeps gpu gradient preview visible while async gpu commit is in flight', async () => {
    const layer = createLayer('layer_gpu_no_flicker');
    const renderer = createMockLayerRenderer();
    const renderPreview = vi.fn();
    const clearPreview = vi.fn();
    const renderGpuPreview = vi.fn();
    const clearGpuPreview = vi.fn();
    let resolveGpuCommit!: (applied: boolean) => void;
    const applyGpuGradientToActiveLayer = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveGpuCommit = resolve;
        })
    );

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
        applyGpuGradientToActiveLayer,
        useGpuGradientPath: true,
        renderGpuPreview,
        clearGpuPreview,
        renderPreview,
        clearPreview,
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(1, 0, { shiftKey: false } as PointerEvent);
      flushNextFrame();
    });

    act(() => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    // Guide overlay clears immediately, GPU preview locks to release endpoint without clearing to old layer.
    expect(clearPreview).toHaveBeenCalledTimes(1);
    expect(clearGpuPreview).not.toHaveBeenCalled();
    expect(renderGpuPreview).toHaveBeenCalledTimes(2);
    expect(renderGpuPreview.mock.calls[1]?.[0]).toMatchObject({
      layerId: layer.id,
      gradientParams: { start: { x: 0, y: 0 }, end: { x: 2, y: 0 } },
    });
    // Blocks re-entrant pointer down while commit is still in flight.
    expect(
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent)
    ).toBe(false);

    await act(async () => {
      resolveGpuCommit(true);
    });

    expect(clearGpuPreview).not.toHaveBeenCalled();
    expect(
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent)
    ).toBe(true);
  });

  it('clears gpu preview when both gpu commit and cpu fallback fail', async () => {
    const layer = createLayer('layer_gpu_fail');
    const renderer = createMockLayerRenderer();
    const clearGpuPreview = vi.fn();
    const applyGpuGradientToActiveLayer = vi.fn(async (_params: unknown) => false);
    const applyGradientToActiveLayer = vi.fn(async (_params: unknown) => false);

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        applyGpuGradientToActiveLayer,
        useGpuGradientPath: true,
        renderGpuPreview: vi.fn(),
        clearGpuPreview,
        renderPreview: vi.fn(),
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
      flushNextFrame();
    });

    await act(async () => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    expect(applyGpuGradientToActiveLayer).toHaveBeenCalledTimes(1);
    expect(applyGradientToActiveLayer).toHaveBeenCalledTimes(1);
    expect(clearGpuPreview).toHaveBeenCalledTimes(1);
  });

  it('keeps cpu preview visible without guide while async cpu commit is in flight', async () => {
    const layer = createLayer('layer_cpu_no_flicker');
    const renderer = createMockLayerRenderer();
    const renderPreview = vi.fn();
    const clearPreview = vi.fn();
    let resolveCpuCommit!: (applied: boolean) => void;
    const applyGradientToActiveLayer = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCpuCommit = resolve;
        })
    );

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        renderPreview,
        clearPreview,
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
      flushNextFrame();
    });

    act(() => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    // Must not clear overlay before CPU commit finishes compositing to main canvas.
    expect(clearPreview).not.toHaveBeenCalled();
    expect(renderPreview).toHaveBeenCalledTimes(2);
    const holdPayload = renderPreview.mock.calls[1]?.[0] as GradientPreviewPayload | undefined;
    expect(holdPayload?.previewLayerCanvas).toBeInstanceOf(HTMLCanvasElement);
    expect(holdPayload?.guide).toBeUndefined();

    await act(async () => {
      resolveCpuCommit(true);
    });

    expect(clearPreview).toHaveBeenCalledTimes(1);
  });

  it('does not trigger clearGpuPreview on callback re-render when idle or committing', async () => {
    const layer = createLayer('layer_stable_cleanup');
    const renderer = createMockLayerRenderer();
    const clearGpuPreview1 = vi.fn();
    const clearGpuPreview2 = vi.fn();
    let resolveGpuCommit!: (applied: boolean) => void;
    const applyGpuGradientToActiveLayer = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveGpuCommit = resolve;
        })
    );

    const { result, rerender } = renderHook(
      ({ clearGpuPreview }) =>
        useGradientTool({
          currentTool: 'gradient',
          activeLayerId: layer.id,
          layers: [layer],
          width: 2,
          height: 2,
          layerRendererRef: { current: renderer },
          applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
          applyGpuGradientToActiveLayer,
          useGpuGradientPath: true,
          renderGpuPreview: vi.fn(),
          clearGpuPreview,
          renderPreview: vi.fn(),
          clearPreview: vi.fn(),
        }),
      { initialProps: { clearGpuPreview: clearGpuPreview1 } }
    );

    rerender({ clearGpuPreview: clearGpuPreview2 });
    expect(clearGpuPreview1).not.toHaveBeenCalled();
    expect(clearGpuPreview2).not.toHaveBeenCalled();

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
      flushNextFrame();
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    rerender({ clearGpuPreview: clearGpuPreview1 });
    expect(clearGpuPreview1).not.toHaveBeenCalled();
    expect(clearGpuPreview2).not.toHaveBeenCalled();

    await act(async () => {
      resolveGpuCommit(true);
    });
  });

  it('falls back to cpu commit when gpu commit returns false', async () => {
    const layer = createLayer('layer_gpu_fallback');
    const renderer = createMockLayerRenderer();
    const applyGradientToActiveLayer = vi.fn(async (_params: unknown) => true);
    const applyGpuGradientToActiveLayer = vi.fn(async (_params: unknown) => false);

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        applyGpuGradientToActiveLayer,
        useGpuGradientPath: true,
        renderGpuPreview: vi.fn(),
        clearGpuPreview: vi.fn(),
        renderPreview: vi.fn(),
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
    });

    await act(async () => {
      result.current.handleGradientPointerUp(2, 0, { shiftKey: false } as PointerEvent);
    });

    expect(applyGpuGradientToActiveLayer).toHaveBeenCalledTimes(1);
    expect(applyGradientToActiveLayer).toHaveBeenCalledTimes(1);
  });

  it('applies shift 45-degree constraint for end point', async () => {
    const layer = createLayer('layer_shift');
    const renderer = createMockLayerRenderer();

    const applyGradientToActiveLayer = vi.fn(async (_params: unknown) => true);

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        renderPreview: vi.fn(),
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(10, 3, { shiftKey: true } as PointerEvent);
      flushNextFrame();
    });

    await act(async () => {
      result.current.handleGradientPointerUp(10, 3, { shiftKey: true } as PointerEvent);
    });

    const payload = applyGradientToActiveLayer.mock.calls[0]?.[0] as
      | { end: { x: number; y: number } }
      | undefined;
    expect(payload).toBeDefined();
    expect(Math.abs(payload!.end.y)).toBeLessThan(0.0001);
  });

  it('does not commit for zero-length drag', async () => {
    const layer = createLayer('layer_zero');
    const renderer = createMockLayerRenderer();

    const applyGradientToActiveLayer = vi.fn(async (_params: unknown) => true);

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer,
        renderPreview: vi.fn(),
        clearPreview: vi.fn(),
      })
    );

    await act(async () => {
      result.current.handleGradientPointerDown(1, 1, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerUp(1, 1, { shiftKey: false } as PointerEvent);
    });

    expect(applyGradientToActiveLayer).not.toHaveBeenCalled();
  });

  it('falls back to guide-only preview when selection mask is pending', () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionMaskPending: true,
    });

    const layer = createLayer('layer_selection_pending');
    const renderer = createMockLayerRenderer();
    const renderPreview = vi.fn();

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
        renderPreview,
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(2, 1, { shiftKey: false } as PointerEvent);
      flushNextFrame();
    });

    expect(renderPreview).toHaveBeenCalledTimes(1);
    const payload = getFirstPreviewPayload(renderPreview);
    expect(payload?.previewLayerCanvas).toBeUndefined();
    expect(payload?.guide?.start).toEqual({ x: 0, y: 0 });
    expect(payload?.guide?.end).toEqual({ x: 2, y: 1 });
  });

  it('throttles preview rendering with requestAnimationFrame', () => {
    const layer = createLayer('layer_throttle');
    const renderer = createMockLayerRenderer();

    const renderPreview = vi.fn();

    const { result } = renderHook(() =>
      useGradientTool({
        currentTool: 'gradient',
        activeLayerId: layer.id,
        layers: [layer],
        width: 2,
        height: 2,
        layerRendererRef: { current: renderer },
        applyGradientToActiveLayer: vi.fn(async (_params: unknown) => true),
        renderPreview,
        clearPreview: vi.fn(),
      })
    );

    act(() => {
      result.current.handleGradientPointerDown(0, 0, {
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      result.current.handleGradientPointerMove(1, 0, { shiftKey: false } as PointerEvent);
      result.current.handleGradientPointerMove(2, 0, { shiftKey: false } as PointerEvent);
    });

    expect(rafQueue.length).toBe(1);

    act(() => {
      flushNextFrame();
    });

    expect(renderPreview).toHaveBeenCalledTimes(1);
  });
});
