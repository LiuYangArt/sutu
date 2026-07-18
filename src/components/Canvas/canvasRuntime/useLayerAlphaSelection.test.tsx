import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import {
  cancelActiveSelectionMaskOperation,
  setSelectionMaskOperationAdapterForTests,
  type SelectionMaskOperationAdapter,
} from '@/stores/selectionMaskOperations';
import { useLayerAlphaSelection } from './useLayerAlphaSelection';

type HookParams = Parameters<typeof useLayerAlphaSelection>[0];

function makeSource(width: number, height: number, alphaAt: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = 7;
      data[index + 1] = 8;
      data[index + 2] = 9;
      data[index + 3] = alphaAt(x, y);
    }
  }
  return new ImageData(data, width, height);
}

const sourceA = () => makeSource(4, 4, (x, y) => (x === 0 && y === 0 ? 255 : 0));
const sourceB = () => makeSource(4, 4, (x, y) => (x >= 2 && y >= 2 ? 255 : 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedStableSelection() {
  const mask = makeSource(4, 4, () => 255);
  useSelectionStore.setState({
    hasSelection: true,
    selectionMask: mask,
    selectionMaskPending: false,
    selectionPath: [
      [
        { x: 0, y: 0 },
        { x: 3, y: 0 },
        { x: 3, y: 3 },
      ],
    ],
    bounds: { x: 0, y: 0, width: 4, height: 4 },
  });
  return mask;
}

function createParams(overrides: Partial<HookParams> = {}): HookParams {
  return {
    width: 4,
    height: 4,
    gpuDisplayActive: true,
    layerRendererRef: { current: null } as RefObject<LayerRenderer | null>,
    gpuRendererRef: { current: null } as RefObject<GpuCanvasRenderer | null>,
    syncGpuLayerToCpu: vi.fn(async () => true),
    pushToast: vi.fn(),
    t: (key: string) => key,
    ...overrides,
  };
}

describe('useLayerAlphaSelection', () => {
  beforeEach(() => {
    useSelectionStore.setState({
      hasSelection: false,
      selectionMask: null,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: null,
      showMarchingAnts: true,
    });
    useHistoryStore.getState().clear();
    delete window.__canvasLoadLayerAlphaSelection;
  });

  afterEach(() => {
    cancelActiveSelectionMaskOperation('test-cleanup');
    setSelectionMaskOperationAdapterForTests(null);
    delete window.__canvasLoadLayerAlphaSelection;
    useSelectionStore.getState().deselectAll();
    useHistoryStore.getState().clear();
  });

  it('reads pixels through the GPU readback only when GPU display is active', async () => {
    const readbackLayerExport = vi.fn(async () => sourceA());
    const params = createParams({
      gpuDisplayActive: true,
      gpuRendererRef: {
        current: { readbackLayerExport } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    renderHook(() => useLayerAlphaSelection(params));

    const status = await window.__canvasLoadLayerAlphaSelection!('layer_a');

    expect(status).toBe('applied');
    expect(readbackLayerExport).toHaveBeenCalledTimes(1);
    expect(readbackLayerExport).toHaveBeenCalledWith({ layerId: 'layer_a', chunkSize: 2048 });
    expect(params.syncGpuLayerToCpu).not.toHaveBeenCalled();

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(state.selectionMaskPending).toBe(false);
    expect(useHistoryStore.getState().undoStack.some((entry) => entry.type === 'selection')).toBe(
      true
    );
  });

  it('does not read back on mount or rerender', () => {
    const readbackLayerExport = vi.fn(async () => sourceA());
    const params = createParams({
      gpuRendererRef: {
        current: { readbackLayerExport } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    const { rerender } = renderHook((props) => useLayerAlphaSelection(props), {
      initialProps: params,
    });

    rerender({ ...params });
    expect(readbackLayerExport).not.toHaveBeenCalled();
    expect(typeof window.__canvasLoadLayerAlphaSelection).toBe('function');
  });

  it('restores the bridge owned by the surviving canvas when the latest canvas unmounts', () => {
    const params = createParams();
    const older = renderHook(() => useLayerAlphaSelection(params));
    const olderBridge = window.__canvasLoadLayerAlphaSelection;
    const newer = renderHook(() => useLayerAlphaSelection(params));
    expect(window.__canvasLoadLayerAlphaSelection).not.toBe(olderBridge);

    newer.unmount();

    expect(window.__canvasLoadLayerAlphaSelection).toBe(olderBridge);
    older.unmount();
    expect(window.__canvasLoadLayerAlphaSelection).toBeUndefined();
  });

  it('syncs once and reads the layer ctx when GPU display is inactive', async () => {
    const getImageData = vi.fn(() => sourceB());
    const getLayer = vi.fn(() => ({ ctx: { getImageData } }));
    const params = createParams({
      gpuDisplayActive: false,
      layerRendererRef: {
        current: { getLayer } as unknown as LayerRenderer,
      } as RefObject<LayerRenderer | null>,
    });
    renderHook(() => useLayerAlphaSelection(params));

    const status = await window.__canvasLoadLayerAlphaSelection!('layer_b');

    expect(status).toBe('applied');
    expect(params.syncGpuLayerToCpu).toHaveBeenCalledTimes(1);
    expect(params.syncGpuLayerToCpu).toHaveBeenCalledWith('layer_b');
    expect(getLayer).toHaveBeenCalledWith('layer_b');
    expect(getImageData).toHaveBeenCalledWith(0, 0, 4, 4);
    expect(useSelectionStore.getState().bounds).toEqual({ x: 2, y: 2, width: 2, height: 2 });
  });

  it('fails with toast and restores the stable selection when the CPU layer is missing', async () => {
    const mask = seedStableSelection();
    const params = createParams({
      gpuDisplayActive: false,
      layerRendererRef: {
        current: { getLayer: vi.fn(() => undefined) } as unknown as LayerRenderer,
      } as RefObject<LayerRenderer | null>,
    });
    renderHook(() => useLayerAlphaSelection(params));

    await expect(window.__canvasLoadLayerAlphaSelection!('missing')).rejects.toThrow(
      /Layer not found/
    );

    expect(params.pushToast).toHaveBeenCalledWith('selection.layerAlpha.error', {
      variant: 'error',
    });
    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.selectionMask).toBe(mask);
  });

  it('does not silently fall back to CPU when the GPU readback fails', async () => {
    seedStableSelection();
    const readbackLayerExport = vi.fn(() => Promise.reject(new Error('gpu lost')));
    const params = createParams({
      gpuDisplayActive: true,
      gpuRendererRef: {
        current: { readbackLayerExport } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    renderHook(() => useLayerAlphaSelection(params));

    await expect(window.__canvasLoadLayerAlphaSelection!('layer_a')).rejects.toThrow(/gpu lost/);

    expect(params.syncGpuLayerToCpu).not.toHaveBeenCalled();
    expect(params.pushToast).toHaveBeenCalledWith('selection.layerAlpha.error', {
      variant: 'error',
    });
    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });
  });

  it('keeps the latest click when readbacks resolve out of order', async () => {
    const slowA = deferred<ImageData>();
    const fastB = deferred<ImageData>();
    const readbackLayerExport = vi.fn((params: { layerId: string }) =>
      params.layerId === 'layer_a' ? slowA.promise : fastB.promise
    );
    const params = createParams({
      gpuRendererRef: {
        current: { readbackLayerExport } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    renderHook(() => useLayerAlphaSelection(params));

    const statusAPromise = window.__canvasLoadLayerAlphaSelection!('layer_a');
    const statusBPromise = window.__canvasLoadLayerAlphaSelection!('layer_b');

    fastB.resolve(sourceB());
    await expect(statusBPromise).resolves.toBe('applied');
    expect(useSelectionStore.getState().bounds).toEqual({ x: 2, y: 2, width: 2, height: 2 });

    slowA.resolve(sourceA());
    await expect(statusAPromise).resolves.toBe('stale');

    // The late A result must not overwrite B.
    const state = useSelectionStore.getState();
    expect(state.bounds).toEqual({ x: 2, y: 2, width: 2, height: 2 });
    expect(state.selectionMaskPending).toBe(false);
    const selectionEntries = useHistoryStore
      .getState()
      .undoStack.filter((entry) => entry.type === 'selection');
    expect(selectionEntries).toHaveLength(1);
  });

  it('cleans the bridge on unmount and never lands a late result', async () => {
    seedStableSelection();
    const pendingReadback = deferred<ImageData>();
    const params = createParams({
      gpuRendererRef: {
        current: {
          readbackLayerExport: vi.fn(() => pendingReadback.promise),
        } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    const { unmount } = renderHook(() => useLayerAlphaSelection(params));

    const statusPromise = window.__canvasLoadLayerAlphaSelection!('layer_a');
    expect(useSelectionStore.getState().selectionMaskPending).toBe(true);

    unmount();

    expect(window.__canvasLoadLayerAlphaSelection).toBeUndefined();
    // Unmount cancels the in-flight request and restores the stable selection.
    const restored = useSelectionStore.getState();
    expect(restored.selectionMaskPending).toBe(false);
    expect(restored.hasSelection).toBe(true);
    expect(restored.bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });

    pendingReadback.resolve(sourceA());
    await expect(statusPromise).resolves.toBe('stale');
    expect(useSelectionStore.getState().bounds).toEqual({ x: 0, y: 0, width: 4, height: 4 });
    expect(params.pushToast).not.toHaveBeenCalled();
  });

  it('cancels a pending outline on unmount without rolling back the exact mask', async () => {
    const pendingOutline = deferred<null>();
    const terminate = vi.fn(() => pendingOutline.reject(new Error('outline cancelled')));
    const mask = sourceA();
    const adapter: SelectionMaskOperationAdapter = {
      run: vi.fn(async () => ({
        mask,
        hasSelection: true,
        path: [],
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        outlineReady: pendingOutline.promise,
      })),
      terminate,
    };
    setSelectionMaskOperationAdapterForTests(adapter);
    const params = createParams({
      gpuRendererRef: {
        current: {
          readbackLayerExport: vi.fn(async () => sourceA()),
        } as unknown as GpuCanvasRenderer,
      } as RefObject<GpuCanvasRenderer | null>,
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = renderHook(() => useLayerAlphaSelection(params));

    await expect(window.__canvasLoadLayerAlphaSelection!('layer_a')).resolves.toBe('applied');
    expect(useSelectionStore.getState().selectionMask).toBe(mask);

    unmount();
    await Promise.resolve();

    expect(terminate).toHaveBeenCalledWith('layer-alpha-selection-unmount');
    expect(useSelectionStore.getState().selectionMask).toBe(mask);
    expect(useSelectionStore.getState().selectionMaskPending).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('outline phase failed'),
      expect.objectContaining({ size: '4x4' })
    );
    errorSpy.mockRestore();
  });
});
