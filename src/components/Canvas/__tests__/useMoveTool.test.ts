import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useMoveTool } from '../useMoveTool';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  peekFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useHistoryStore } from '@/stores/history';
import type { Layer } from '@/stores/document';
import { LayerRenderer } from '@/utils/layerRenderer';

type MockContext2D = CanvasRenderingContext2D & {
  getImageData: ReturnType<typeof vi.fn>;
  __compositeOps: string[];
};

const mockContexts: MockContext2D[] = [];

function createMockContext(canvas: HTMLCanvasElement): MockContext2D {
  const ctx = {
    canvas,
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    getImageData: vi.fn((_x = 0, _y = 0, w = canvas.width, h = canvas.height) => {
      const width = Math.max(1, Math.floor(Number(w) || 1));
      const height = Math.max(1, Math.floor(Number(h) || 1));
      return new ImageData(new Uint8ClampedArray(width * height * 4), width, height);
    }),
    putImageData: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    fillStyle: '#fff',
    __compositeOps: ['source-over'],
  } as unknown as MockContext2D;
  let compositeOp = 'source-over';
  Object.defineProperty(ctx, 'globalCompositeOperation', {
    configurable: true,
    enumerable: true,
    get() {
      return compositeOp;
    },
    set(value: string) {
      compositeOp = value;
      ctx.__compositeOps.push(value);
    },
  });
  mockContexts.push(ctx);
  return ctx;
}

function makeLayerCanvas(id: string, width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as MockContext2D;
  return {
    id,
    canvas,
    ctx,
    visible: true,
    opacity: 100,
    blendMode: 'normal',
    isBackground: false,
  };
}

async function flushAsync(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

function buildSelectionMask(width: number, height: number): ImageData {
  const maskData = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < maskData.length; i += 4) {
    maskData[i + 3] = 255;
  }
  return new ImageData(maskData, width, height);
}

function cloneMask(mask: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(mask.data), mask.width, mask.height);
}
function upsertTestFloatingSession(args: {
  layerId: string;
  selectionMask: ImageData;
  offsetX?: number;
  offsetY?: number;
  ownerTool: 'move' | 'transform';
  canvasWidth: number;
  canvasHeight: number;
  historyEntryId?: string | null;
  selectionBefore?: SelectionSnapshot;
}): void {
  const bounds = useSelectionStore.getState().bounds ?? {
    x: 0,
    y: 0,
    width: args.canvasWidth,
    height: args.canvasHeight,
  };
  const localWidth = Math.max(1, Math.ceil(bounds.width));
  const localHeight = Math.max(1, Math.ceil(bounds.height));
  const floatingCanvas = document.createElement('canvas');
  floatingCanvas.width = localWidth;
  floatingCanvas.height = localHeight;
  upsertFloatingSelectionSession({
    layerId: args.layerId,
    ownerTool: args.ownerTool,
    sourceBounds: bounds,
    mask: new ImageData(localWidth, localHeight),
    floatingCanvas,
    offsetX: args.offsetX ?? 0,
    offsetY: args.offsetY ?? 0,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    sourceId: 'test-source-id',
    revision: useSelectionStore.getState().selectionMaskBuildId,
    historyEntryId: args.historyEntryId ?? null,
    selectionBefore: args.selectionBefore,
  });
}

function resetCompositeOpsHistory(
  contexts: Array<MockContext2D | null | undefined> = mockContexts
): void {
  for (const ctx of contexts) {
    if (!ctx) continue;
    ctx.__compositeOps.length = 0;
    ctx.__compositeOps.push('source-over');
  }
}

function hasCompositeOperation(operation: string): boolean {
  return mockContexts.some((ctx) => ctx.__compositeOps.includes(operation));
}

function prepareGpuPreviewResult(params: {
  sessionId: string;
  sourceId: string;
  historyEntryId?: string | null;
}) {
  return {
    sessionId: params.sessionId,
    sourceId: params.sourceId,
    historyEntryId: params.historyEntryId ?? 'move-gpu-entry',
    historySnapshotMode: 'gpu' as const,
    cpuBeforeImage: null,
  };
}

describe('useMoveTool', () => {
  beforeEach(() => {
    mockContexts.length = 0;
    useSelectionStore.getState().deselectAll();
    useHistoryStore.getState().clear();
    clearFloatingSelectionSession();

    vi.spyOn(HTMLCanvasElement.prototype as any, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement
    ) {
      const key = '__sutu_ctx__' as const;
      const self = this as HTMLCanvasElement & { __sutu_ctx__?: MockContext2D };
      if (!self[key]) {
        self[key] = createMockContext(this);
      }
      return self[key] as unknown as CanvasRenderingContext2D;
    } as any);
  });

  afterEach(() => {
    useSelectionStore.getState().deselectAll();
    useHistoryStore.getState().clear();
    clearFloatingSelectionSession();
    vi.restoreAllMocks();
  });

  it('Ctrl+click picks top-most visible layer by alpha', async () => {
    const width = 32;
    const height = 32;
    const bottomLayer = makeLayerCanvas('bottom', width, height);
    const topLayer = makeLayerCanvas('top', width, height);
    topLayer.ctx.getImageData.mockReturnValueOnce(
      new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1)
    );

    const layerMap = new Map([
      ['bottom', bottomLayer],
      ['top', topLayer],
    ]);
    const renderer = {
      getLayer: vi.fn((id: string) => layerMap.get(id)),
    } as unknown as LayerRenderer;

    const setActiveLayer = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [
          { id: 'bottom', visible: true, opacity: 100 } as Layer,
          { id: 'top', visible: true, opacity: 100 } as Layer,
        ],
        activeLayerId: 'bottom',
        width,
        height,
        setActiveLayer,
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(10, 10, { ctrlKey: true, pointerId: 1 });
    });
    await act(async () => {
      await flushAsync();
    });

    expect(setActiveLayer).toHaveBeenCalledWith('top');
  });

  it.each([false, true])(
    'previews while capture is pending and only saves to its original document (switched=%s)',
    async (switched) => {
      const width = 32;
      const height = 32;
      const layerA = makeLayerCanvas('layerA', width, height);
      const renderer = {
        getLayer: vi.fn(() => layerA),
      } as unknown as LayerRenderer;

      let resolveCapture: (() => void) | null = null;
      const captureBeforeImage = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCapture = resolve;
          })
      );
      const saveStrokeToHistory = vi.fn();
      const compositeAndRender = vi.fn();

      const { result } = renderHook(() =>
        useMoveTool({
          layerRendererRef: { current: renderer },
          currentTool: 'move',
          layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
          activeLayerId: 'layerA',
          width,
          height,
          setActiveLayer: vi.fn(),
          syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
          captureBeforeImage,
          discardCapturedStrokeHistory: vi.fn(),
          saveStrokeToHistory,
          markLayerDirty: vi.fn(),
          compositeAndRender,
          updateThumbnail: vi.fn(),
        })
      );

      act(() => {
        result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 7 });
        result.current.handleMovePointerMove(12, 10, { pointerId: 7 });
        result.current.handleMovePointerUp(12, 10, { pointerId: 7 });
      });

      const hasMovePreviewCallBeforeCaptureDone = compositeAndRender.mock.calls.some((call) => {
        const payload = call[0] as
          | { movePreview?: { layerId: string }; clipRect?: { left: number; top: number } }
          | undefined;
        return payload?.movePreview?.layerId === 'layerA';
      });
      expect(hasMovePreviewCallBeforeCaptureDone).toBe(true);
      expect(saveStrokeToHistory).not.toHaveBeenCalled();

      await waitFor(() => {
        expect(captureBeforeImage).toHaveBeenCalledWith(false);
        expect(resolveCapture).toBeTypeOf('function');
      });
      act(() => {
        if (switched) bumpDocumentSessionEpoch();
        resolveCapture?.();
      });
      await act(async () => {
        await flushAsync(8);
      });

      if (switched) {
        expect(saveStrokeToHistory).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => {
        expect(saveStrokeToHistory).toHaveBeenCalledTimes(1);
      });
    }
  );

  it('selection drag uses composite injection movePreview instead of writing layer during preview', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' },
          { x: 10, y: 2, type: 'polygonal' },
          { x: 10, y: 10, type: 'polygonal' },
          { x: 2, y: 10, type: 'polygonal' },
          { x: 2, y: 2, type: 'polygonal' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const compositeAndRender = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 51 });
      result.current.handleMovePointerMove(14, 14, { pointerId: 51 });
    });

    const hasMovePreviewCall = compositeAndRender.mock.calls.some((call) => {
      const payload = call[0] as
        | { movePreview?: { layerId: string }; clipRect?: { left: number; top: number } }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA';
    });
    expect(hasMovePreviewCall).toBe(true);

    const previewCanvas = compositeAndRender.mock.calls.find((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string; canvas?: HTMLCanvasElement };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA';
    })?.[0]?.movePreview?.canvas;
    expect(previewCanvas).toBeTruthy();

    const previewCtx = previewCanvas?.getContext('2d', {
      willReadFrequently: true,
    }) as MockContext2D | null;
    const previewDrawImage = previewCtx
      ? (previewCtx.drawImage as unknown as ReturnType<typeof vi.fn>)
      : null;
    const primedFromCanvas =
      previewDrawImage?.mock.calls.some(
        (call: unknown[]) => call[0] instanceof HTMLCanvasElement && call[1] === 0 && call[2] === 0
      ) ?? false;
    expect(primedFromCanvas).toBe(true);

    const previewDrawCount = (layerA.ctx.drawImage as unknown as ReturnType<typeof vi.fn>).mock
      .calls.length;
    expect(previewDrawCount).toBe(0);

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('selection drag keeps polygonal selection path semantics after commit', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' },
          { x: 10, y: 2, type: 'polygonal' },
          { x: 10, y: 10, type: 'polygonal' },
          { x: 2, y: 10, type: 'polygonal' },
          { x: 2, y: 2, type: 'polygonal' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const saveStrokeToHistory = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 52 });
      result.current.handleMovePointerMove(14, 14, { pointerId: 52 });
      result.current.handleMovePointerUp(14, 14, { pointerId: 52 });
    });

    await waitFor(() => {
      expect(saveStrokeToHistory).toHaveBeenCalledTimes(1);
    });

    const state = useSelectionStore.getState();
    expect(state.selectionPath[0]).toHaveLength(5);
    expect(state.selectionPath[0]?.every((point) => point.type === 'polygonal')).toBe(true);
    expect(state.bounds).toEqual({ x: 12, y: 12, width: 8, height: 8 });

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('reuses shared floating session for first move after transform commit', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const selectionMask = buildSelectionMask(width, height);
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'freehand' },
          { x: 10, y: 2, type: 'freehand' },
          { x: 10, y: 10, type: 'freehand' },
          { x: 2, y: 10, type: 'freehand' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const floatingImage = new ImageData(width, height);
    for (let i = 0; i < floatingImage.data.length; i += 4) {
      floatingImage.data[i + 3] = 255;
    }
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: selectionMask,
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: width,
      canvasHeight: height,
    });

    const compositeAndRender = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 151 });
      result.current.handleMovePointerMove(8, 8, { pointerId: 151 });
    });

    const previewCanvas = compositeAndRender.mock.calls.find((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string; canvas?: HTMLCanvasElement };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA';
    })?.[0]?.movePreview?.canvas;
    expect(previewCanvas).toBeTruthy();
    const previewCtx = previewCanvas?.getContext('2d', {
      willReadFrequently: true,
    }) as MockContext2D | null;
    const previewDrawImage = previewCtx
      ? (previewCtx.drawImage as unknown as ReturnType<typeof vi.fn>)
      : null;
    const usedLayerCanvasAsBase =
      previewDrawImage?.mock.calls.some((call: unknown[]) => call[0] === layerA.canvas) ?? false;
    expect(usedLayerCanvasAsBase).toBe(false);

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('reuses shared local pixels while rebuilding the CPU fallback source hole', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const selectionMask = buildSelectionMask(width, height);
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'freehand' },
          { x: 10, y: 2, type: 'freehand' },
          { x: 10, y: 10, type: 'freehand' },
          { x: 2, y: 10, type: 'freehand' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 201 });
      result.current.handleMovePointerMove(8, 8, { pointerId: 201 });
      result.current.handleMovePointerUp(8, 8, { pointerId: 201 });
    });
    await act(async () => {
      await flushAsync();
    });

    const committedMask = useSelectionStore.getState().selectionMask;
    expect(committedMask).toBeTruthy();
    expect(
      bindFloatingSelectionSession({
        sessionId: peekFloatingSelectionSession()!.sessionId,
        layerId: 'layerA',
        revision: useSelectionStore.getState().selectionMaskBuildId,
      })
    ).toBeTruthy();

    resetCompositeOpsHistory();

    act(() => {
      result.current.handleMovePointerDown(8, 8, { ctrlKey: false, pointerId: 202 });
      result.current.handleMovePointerMove(12, 12, { pointerId: 202 });
      result.current.handleMovePointerUp(12, 12, { pointerId: 202 });
    });
    await act(async () => {
      await flushAsync();
    });

    expect(hasCompositeOperation('destination-out')).toBe(true);
    const reusableSession = peekFloatingSelectionSession();
    expect(reusableSession).toBeTruthy();
    expect(
      bindFloatingSelectionSession({
        sessionId: reusableSession!.sessionId,
        layerId: 'layerA',
        revision: useSelectionStore.getState().selectionMaskBuildId,
      })
    ).toBeTruthy();
    useSelectionStore.getState().selectAll(width, height);
    expect(
      bindFloatingSelectionSession({
        sessionId: reusableSession!.sessionId,
        layerId: 'layerA',
        revision: useSelectionStore.getState().selectionMaskBuildId,
      })
    ).toBeNull();
    act(() => {
      result.current.finalizeFloatingSelectionSession('selection-shape-changed');
    });
    expect(peekFloatingSelectionSession()).toBeNull();

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('binds shared session when selection mask instance changes but alpha is same', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const originalMask = buildSelectionMask(width, height);
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: originalMask,
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: width,
      canvasHeight: height,
    });

    const clonedSelectionMask = cloneMask(originalMask);
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: clonedSelectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'freehand' },
          { x: 10, y: 2, type: 'freehand' },
          { x: 10, y: 10, type: 'freehand' },
          { x: 2, y: 10, type: 'freehand' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const compositeAndRender = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 161 });
      result.current.handleMovePointerMove(8, 8, { pointerId: 161 });
    });

    const previewCanvas = compositeAndRender.mock.calls.find((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string; canvas?: HTMLCanvasElement };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA';
    })?.[0]?.movePreview?.canvas;
    expect(previewCanvas).toBeTruthy();
    const previewCtx = previewCanvas?.getContext('2d', {
      willReadFrequently: true,
    }) as MockContext2D | null;
    const previewDrawImage = previewCtx
      ? (previewCtx.drawImage as unknown as ReturnType<typeof vi.fn>)
      : null;
    const usedLayerCanvasAsBase =
      previewDrawImage?.mock.calls.some((call: unknown[]) => call[0] === layerA.canvas) ?? false;
    expect(usedLayerCanvasAsBase).toBe(false);

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('creates shared floating session from layer split when no reusable session exists', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const selectionMask = buildSelectionMask(width, height);
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 4, y: 4, type: 'freehand' },
          { x: 12, y: 4, type: 'freehand' },
          { x: 12, y: 12, type: 'freehand' },
          { x: 4, y: 12, type: 'freehand' },
        ],
      ],
      bounds: { x: 4, y: 4, width: 8, height: 8 },
    });

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(6, 6, { ctrlKey: false, pointerId: 171 });
      result.current.handleMovePointerMove(9, 9, { pointerId: 171 });
    });

    const boundSession = bindFloatingSelectionSession({
      sessionId: peekFloatingSelectionSession()!.sessionId,
      layerId: 'layerA',
      revision: useSelectionStore.getState().selectionMaskBuildId,
    });
    expect(boundSession).toBeTruthy();
    expect(boundSession?.baseCanvas.width).toBe(width);
    expect(boundSession?.baseCanvas.height).toBe(height);
    expect(boundSession?.floatingCanvas.width).toBe(11);
    expect(boundSession?.floatingCanvas.height).toBe(11);
  });

  it('cancel floating move session rolls back pre-cut state without history', () => {
    const width = 20;
    const height = 20;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionBefore = useSelectionStore.getState().createSnapshot();
    const historyEntryId = 'move-cancel-entry';
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: buildSelectionMask(width, height),
      offsetX: 3,
      offsetY: 2,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId,
      selectionBefore,
    });
    const discardMoveSelectionGpuCommit = vi.fn(() => ({ rolledBack: true }));
    const discardCapturedStrokeHistory = vi.fn();
    const anchorMoveSelectionGpu = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory,
        anchorMoveSelectionGpu,
        discardMoveSelectionGpuCommit,
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      useSelectionStore.getState().selectAll(width, height);
      result.current.finalizeFloatingSelectionSession('cancel');
    });

    expect(anchorMoveSelectionGpu).not.toHaveBeenCalled();
    expect(discardMoveSelectionGpuCommit).toHaveBeenCalledWith(historyEntryId);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(discardCapturedStrokeHistory).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().createSnapshot()).toEqual(selectionBefore);
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('tool switch anchors an existing floating move session', () => {
    const width = 20;
    const height = 20;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: buildSelectionMask(width, height),
      offsetX: 4,
      offsetY: 1,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId: 'move-tool-switch-entry',
    });
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: 'move-tool-switch-entry',
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const { rerender } = renderHook(
      ({ currentTool }: { currentTool: 'move' | 'brush' }) =>
        useMoveTool({
          layerRendererRef: { current: renderer },
          currentTool,
          layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
          activeLayerId: 'layerA',
          width,
          height,
          setActiveLayer: vi.fn(),
          syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
          captureBeforeImage: vi.fn(async () => undefined),
          discardCapturedStrokeHistory: vi.fn(),
          anchorMoveSelectionGpu,
          clearMoveSelectionGpuPreview: vi.fn(),
          saveStrokeToHistory: vi.fn(),
          markLayerDirty: vi.fn(),
          compositeAndRender: vi.fn(),
          updateThumbnail: vi.fn(),
        }),
      { initialProps: { currentTool: 'move' } }
    );

    rerender({ currentTool: 'brush' });

    expect(anchorMoveSelectionGpu).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: 'move-tool-switch-entry', dx: 4, dy: 1 })
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('finalizeFloatingSelectionSession merges and closes shared session', () => {
    const width = 20;
    const height = 20;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const selectionMask = buildSelectionMask(width, height);
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: selectionMask,
      offsetX: 2,
      offsetY: 1,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId: 'move-gpu-entry',
    });

    const markLayerDirty = vi.fn();
    const updateThumbnail = vi.fn();
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: 'move-gpu-entry',
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        anchorMoveSelectionGpu,
        markLayerDirty,
        compositeAndRender: vi.fn(),
        updateThumbnail,
      })
    );

    act(() => {
      result.current.finalizeFloatingSelectionSession('test-finalize');
    });

    expect(peekFloatingSelectionSession()).toBeNull();
    expect(anchorMoveSelectionGpu).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'move-gpu-entry',
        dx: 2,
        dy: 1,
        captureHistory: true,
      })
    );
    const historyEntry = useHistoryStore.getState().undoStack[0];
    expect(historyEntry).toMatchObject({ type: 'stroke', snapshotMode: 'gpu' });
    expect(updateThumbnail).toHaveBeenCalledWith('layerA');
  });

  it('finalizeFloatingSelectionSession clears transform-owned session without secondary merge', () => {
    const width = 20;
    const height = 20;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const selectionMask = buildSelectionMask(width, height);
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask: selectionMask,
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId: 'move-gpu-entry',
    });

    const markLayerDirty = vi.fn();
    const updateThumbnail = vi.fn();
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: 'move-gpu-entry',
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const compositeAndRender = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        anchorMoveSelectionGpu,
        markLayerDirty,
        compositeAndRender,
        updateThumbnail,
      })
    );

    act(() => {
      result.current.finalizeFloatingSelectionSession('test-transform-finalize');
    });

    expect(peekFloatingSelectionSession()).toBeNull();
    expect(markLayerDirty).not.toHaveBeenCalled();
    expect(updateThumbnail).not.toHaveBeenCalled();
    expect(layerA.ctx.clearRect).not.toHaveBeenCalled();
    expect(compositeAndRender).toHaveBeenCalled();
  });

  it('drops a move-owned floating session by releasing its GPU source without committing pixels', () => {
    const width = 20;
    const height = 20;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionMask = buildSelectionMask(width, height);
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask,
      offsetX: 2,
      offsetY: 1,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
    });
    const clearMoveSelectionGpuPreview = vi.fn();
    const anchorMoveSelectionGpu = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview: vi.fn(),
        renderMoveSelectionGpuPreview: vi.fn(),
        anchorMoveSelectionGpu,
        clearMoveSelectionGpuPreview,
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.finalizeFloatingSelectionSession('test-drop');
    });

    expect(clearMoveSelectionGpuPreview).toHaveBeenCalledWith(['test-source-id'], 'test-drop');
    expect(anchorMoveSelectionGpu).not.toHaveBeenCalled();
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('selection preview redraw clears clip rect instead of copy-clearing full canvas', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' },
          { x: 10, y: 2, type: 'polygonal' },
          { x: 10, y: 10, type: 'polygonal' },
          { x: 2, y: 10, type: 'polygonal' },
          { x: 2, y: 2, type: 'polygonal' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const compositeAndRender = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(3, 3, { ctrlKey: false, pointerId: 91 });
      result.current.handleMovePointerMove(7, 7, { pointerId: 91 });
    });

    const previewCall = compositeAndRender.mock.calls.find((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string; canvas?: HTMLCanvasElement };
            clipRect?: { left: number; top: number; right: number; bottom: number };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA' && !!payload.clipRect;
    })?.[0] as
      | {
          movePreview?: { layerId: string; canvas?: HTMLCanvasElement };
          clipRect?: { left: number; top: number; right: number; bottom: number };
        }
      | undefined;

    expect(previewCall?.clipRect).toBeTruthy();
    const previewCanvas = previewCall?.movePreview?.canvas;
    expect(previewCanvas).toBeTruthy();
    const previewCtx = previewCanvas?.getContext('2d', {
      willReadFrequently: true,
    }) as MockContext2D | null;
    const previewClearRectCalls = previewCtx
      ? (previewCtx.clearRect as unknown as ReturnType<typeof vi.fn>).mock.calls
      : [];
    const clipRect = previewCall?.clipRect;
    const expected = clipRect
      ? [
          clipRect.left,
          clipRect.top,
          clipRect.right - clipRect.left,
          clipRect.bottom - clipRect.top,
        ]
      : null;
    const hasClipClearCall =
      !!expected &&
      previewClearRectCalls.some(
        (call: unknown[]) =>
          call[0] === expected[0] &&
          call[1] === expected[1] &&
          call[2] === expected[2] &&
          call[3] === expected[3]
      );
    expect(hasClipClearCall).toBe(true);

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('falls back to CPU history when GPU move prepare returns no session', async () => {
    const width = 24;
    const height = 24;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 1, y: 1, type: 'polygonal' },
          { x: 8, y: 1, type: 'polygonal' },
          { x: 8, y: 8, type: 'polygonal' },
          { x: 1, y: 8, type: 'polygonal' },
          { x: 1, y: 1, type: 'polygonal' },
        ],
      ],
      bounds: { x: 1, y: 1, width: 7, height: 7 },
    });
    const captureBeforeImage = vi.fn(async () => undefined);
    const saveStrokeToHistory = vi.fn();
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage,
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview: vi.fn(() => null),
        renderMoveSelectionGpuPreview: vi.fn(() => true),
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(2, 2, { ctrlKey: false, pointerId: 24 });
      result.current.handleMovePointerMove(9, 9, { pointerId: 24 });
      result.current.handleMovePointerUp(9, 9, { pointerId: 24 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(consoleWarn).toHaveBeenCalledWith(
      '[move-diag] GPU move preview unavailable; falling back to CPU move session',
      expect.objectContaining({ layerId: 'layerA' })
    );
    expect(captureBeforeImage).toHaveBeenCalledWith(false);
    expect(saveStrokeToHistory).toHaveBeenCalledTimes(1);
    expect(peekFloatingSelectionSession()).toMatchObject({ historyEntryId: null });
  });
  it('saves selection before/after snapshots after capture resolved', async () => {
    const width = 24;
    const height = 24;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 1, y: 1, type: 'polygonal' },
          { x: 8, y: 1, type: 'polygonal' },
          { x: 8, y: 8, type: 'polygonal' },
          { x: 1, y: 8, type: 'polygonal' },
          { x: 1, y: 1, type: 'polygonal' },
        ],
      ],
      bounds: { x: 1, y: 1, width: 7, height: 7 },
    });

    let resolveCapture: (() => void) | null = null;
    const captureBeforeImage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCapture = resolve;
        })
    );
    const saveStrokeToHistory = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage,
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(2, 2, { ctrlKey: false, pointerId: 21 });
      result.current.handleMovePointerMove(9, 9, { pointerId: 21 });
      result.current.handleMovePointerUp(9, 9, { pointerId: 21 });
    });

    expect(saveStrokeToHistory).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(captureBeforeImage).toHaveBeenCalledWith(false);
      expect(resolveCapture).toBeTypeOf('function');
    });
    act(() => {
      resolveCapture?.();
    });
    await act(async () => {
      await flushAsync(8);
    });

    await waitFor(() => {
      expect(saveStrokeToHistory).toHaveBeenCalledTimes(1);
    });
    const payload = saveStrokeToHistory.mock.calls[0]?.[0];
    expect(payload?.selectionBefore).toBeTruthy();
    expect(payload?.selectionAfter).toBeTruthy();
  });

  it('passes clipped dirty rect during preview', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    const compositeAndRender = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
        getVisibleCanvasRect: () => ({ left: 4, top: 5, right: 20, bottom: 21 }),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(6, 7, { ctrlKey: false, pointerId: 31 });
      result.current.handleMovePointerMove(12, 10, { pointerId: 31 });
    });

    const previewCallMatched = compositeAndRender.mock.calls.some((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string };
            clipRect?: { left: number; top: number; right: number; bottom: number };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA' && payload?.clipRect?.left === 4;
    });
    expect(previewCallMatched).toBe(true);

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('expands selection preview bounds to avoid edge clipping during drag', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = {
      getLayer: vi.fn(() => layerA),
    } as unknown as LayerRenderer;

    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' },
          { x: 10, y: 2, type: 'polygonal' },
          { x: 10, y: 10, type: 'polygonal' },
          { x: 2, y: 10, type: 'polygonal' },
          { x: 2, y: 2, type: 'polygonal' },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });

    const compositeAndRender = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    act(() => {
      result.current.handleMovePointerDown(3, 3, { ctrlKey: false, pointerId: 77 });
      result.current.handleMovePointerMove(6, 6, { pointerId: 77 });
    });

    const previewCall = compositeAndRender.mock.calls.find((call) => {
      const payload = call[0] as
        | {
            movePreview?: { layerId: string };
            clipRect?: { left: number; top: number; right: number; bottom: number };
          }
        | undefined;
      return payload?.movePreview?.layerId === 'layerA';
    })?.[0] as
      | {
          movePreview?: { layerId: string };
          clipRect?: { left: number; top: number; right: number; bottom: number };
        }
      | undefined;

    expect(previewCall?.clipRect).toEqual({ left: 0, top: 0, right: 19, bottom: 19 });

    await act(async () => {
      await flushAsync(8);
    });

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('does not allocate or capture history below the drag threshold', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const captureBeforeImage = vi.fn(async () => undefined);
    const discardCapturedStrokeHistory = vi.fn();
    const saveStrokeToHistory = vi.fn();

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage,
        discardCapturedStrokeHistory,
        saveStrokeToHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    const createElementSpy = vi.spyOn(document, 'createElement');
    const contextCountBeforePointerDown = mockContexts.length;
    act(() => {
      result.current.handleMovePointerDown(8, 8, { ctrlKey: false, pointerId: 91 });
      result.current.handleMovePointerMove(9, 9, { pointerId: 91 });
      result.current.handleMovePointerUp(9, 9, { pointerId: 91 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(createElementSpy.mock.calls.some(([tagName]) => tagName === 'canvas')).toBe(false);
    expect(mockContexts).toHaveLength(contextCountBeforePointerDown);
    expect(captureBeforeImage).not.toHaveBeenCalled();
    expect(discardCapturedStrokeHistory).not.toHaveBeenCalled();
    expect(saveStrokeToHistory).not.toHaveBeenCalled();
  });

  it('uses transient offsets and GPU rendering without mutating the durable path during drag', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const originalPath = [
      [
        { x: 2, y: 2, type: 'polygonal' as const },
        { x: 10, y: 2, type: 'polygonal' as const },
        { x: 10, y: 10, type: 'polygonal' as const },
        { x: 2, y: 2, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: originalPath,
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    const preparationOrder: string[] = [];
    let resolvePreviewPaint: (() => void) | undefined;
    const previewPaintPromise = new Promise<void>((resolve) => {
      resolvePreviewPaint = resolve;
    });
    const captureBeforeImage = vi.fn(async () => {
      preparationOrder.push('history-capture');
    });
    const sessionSelectionMask = useSelectionStore.getState().selectionMask;
    const prepareMoveSelectionGpuPreview = vi.fn(
      (params: { sessionId: string; sourceId: string; selectionMask: ImageData }) => {
        preparationOrder.push('gpu-preview');
        return prepareGpuPreviewResult(params);
      }
    );
    const renderMoveSelectionGpuPreview = vi.fn(() => true);
    const compositeAndRender = vi.fn();
    const saveStrokeToHistory = vi.fn();
    const pendingFrames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (callback: FrameRequestCallback) => {
        pendingFrames.push(callback);
        return pendingFrames.length;
      }
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage,
        discardCapturedStrokeHistory: vi.fn(),
        waitForMovePreviewPaint: vi.fn(() => {
          preparationOrder.push('preview-painted');
          return previewPaintPromise;
        }),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview,
        renderMoveSelectionGpuPreview,
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 92 });
      result.current.handleMovePointerMove(7, 7, { pointerId: 92 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(prepareMoveSelectionGpuPreview).toHaveBeenCalledTimes(1);
    const preparedMask = prepareMoveSelectionGpuPreview.mock.calls[0]?.[0].selectionMask;
    expect(preparedMask).not.toBe(sessionSelectionMask);
    expect(preparedMask).toMatchObject({ width: 11, height: 11 });
    expect(renderMoveSelectionGpuPreview).toHaveBeenCalledWith(
      expect.objectContaining({ dx: 3, dy: 3 })
    );
    expect(preparationOrder).toEqual(['gpu-preview', 'preview-painted']);
    expect(captureBeforeImage).not.toHaveBeenCalled();

    act(() => {
      pendingFrames.shift()?.(0);
      result.current.handleMovePointerMove(9, 7, { pointerId: 92 });
      pendingFrames.shift()?.(16);
    });
    await act(async () => {
      resolvePreviewPaint?.();
      await flushAsync(8);
    });

    expect(preparationOrder).toEqual(['gpu-preview', 'preview-painted']);
    expect(captureBeforeImage).not.toHaveBeenCalled();
    expect(renderMoveSelectionGpuPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ dx: 5, dy: 3 })
    );
    expect(useSelectionStore.getState().selectionPath).toBe(originalPath);
    expect(compositeAndRender.mock.calls.some((call) => Boolean(call[0]?.movePreview))).toBe(false);

    act(() => {
      result.current.handleMovePointerUp(9, 7, { pointerId: 92 });
    });
    await act(async () => {
      await flushAsync(8);
    });
    expect(saveStrokeToHistory).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(peekFloatingSelectionSession()).toMatchObject({
      offsetX: 5,
      offsetY: 3,
      historyEntryId: 'move-gpu-entry',
    });
    expect(useSelectionStore.getState().selectionPath).not.toBe(originalPath);
  });

  it('keeps GPU floating session bindable after commit and reuses source texture', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionPath = [
      [
        { x: 2, y: 2, type: 'polygonal' as const },
        { x: 10, y: 2, type: 'polygonal' as const },
        { x: 10, y: 10, type: 'polygonal' as const },
        { x: 2, y: 2, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionMaskBuildId: 10,
      revision: 10,
      selectionPath,
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    const prepareMoveSelectionGpuPreview = vi.fn(prepareGpuPreviewResult);
    const clearMoveSelectionGpuPreview = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview,
        renderMoveSelectionGpuPreview: vi.fn(() => true),
        clearMoveSelectionGpuPreview,
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 301 });
      result.current.handleMovePointerMove(9, 7, { pointerId: 301 });
      result.current.handleMovePointerUp(9, 7, { pointerId: 301 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(clearMoveSelectionGpuPreview).not.toHaveBeenCalled();
    const persisted = peekFloatingSelectionSession();
    expect(persisted).toMatchObject({
      layerId: 'layerA',
      sourceId: expect.stringContaining('move-selection-'),
      sourceBounds: { x: 1, y: 1, width: 11, height: 11 },
      offsetX: 5,
      offsetY: 3,
      revision: useSelectionStore.getState().selectionMaskBuildId,
    });
    expect(
      bindFloatingSelectionSession({
        sessionId: persisted!.sessionId,
        layerId: 'layerA',
        revision: useSelectionStore.getState().selectionMaskBuildId,
      })
    ).toBe(persisted);

    act(() => {
      expect(result.current.handleMovePointerDown(9, 7, { ctrlKey: false, pointerId: 302 })).toBe(
        true
      );
      result.current.handleMovePointerMove(12, 7, { pointerId: 302 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(prepareMoveSelectionGpuPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceId: persisted!.sourceId,
        reuseSourceId: persisted!.sourceId,
        initialDx: 5,
        initialDy: 3,
      })
    );
  });

  it('anchors the persisted GPU move history entry after a second gesture', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionMask = buildSelectionMask(width, height);
    const historyEntryId = 'move-gpu-entry';
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionMaskBuildId: 10,
      revision: 10,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' as const },
          { x: 10, y: 2, type: 'polygonal' as const },
          { x: 10, y: 10, type: 'polygonal' as const },
          { x: 2, y: 2, type: 'polygonal' as const },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask,
      offsetX: 5,
      offsetY: 3,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId,
    });
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: historyEntryId,
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview: vi.fn(prepareGpuPreviewResult),
        renderMoveSelectionGpuPreview: vi.fn(() => true),
        anchorMoveSelectionGpu,
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(9, 7, { ctrlKey: false, pointerId: 402 });
      result.current.handleMovePointerMove(12, 7, { pointerId: 402 });
      result.current.handleMovePointerUp(12, 7, { pointerId: 402 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(anchorMoveSelectionGpu).not.toHaveBeenCalled();

    act(() => {
      result.current.finalizeFloatingSelectionSession('test-finalize');
    });

    expect(anchorMoveSelectionGpu).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: historyEntryId, dx: 8, dy: 3 })
    );
  });
  it('preserves the initial selection snapshot across repeated GPU floating gestures', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionMask = buildSelectionMask(width, height);
    const originalPath = [
      [
        { x: 2, y: 2, type: 'polygonal' as const },
        { x: 10, y: 2, type: 'polygonal' as const },
        { x: 10, y: 10, type: 'polygonal' as const },
        { x: 2, y: 2, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionMaskBuildId: 10,
      revision: 10,
      selectionPath: originalPath,
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    const prepareMoveSelectionGpuPreview = vi.fn(prepareGpuPreviewResult);
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: 'move-gpu-entry',
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview,
        renderMoveSelectionGpuPreview: vi.fn(() => true),
        anchorMoveSelectionGpu,
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 701 });
      result.current.handleMovePointerMove(9, 7, { pointerId: 701 });
      result.current.handleMovePointerUp(9, 7, { pointerId: 701 });
    });
    await act(async () => {
      await flushAsync(8);
    });
    act(() => {
      result.current.handleMovePointerDown(9, 7, { ctrlKey: false, pointerId: 702 });
      result.current.handleMovePointerMove(12, 7, { pointerId: 702 });
      result.current.handleMovePointerUp(12, 7, { pointerId: 702 });
    });
    await act(async () => {
      await flushAsync(8);
    });
    act(() => {
      result.current.finalizeFloatingSelectionSession('test-finalize');
    });

    const historyEntry = useHistoryStore.getState().undoStack[0];
    expect(historyEntry).toMatchObject({ type: 'stroke', snapshotMode: 'gpu' });
    if (historyEntry?.type !== 'stroke') throw new Error('Expected stroke history entry');
    expect(historyEntry.selectionBefore?.selectionPath).toEqual(originalPath);
    expect(historyEntry.selectionAfter?.bounds).toMatchObject({ x: 10, y: 5 });
  });
  it('clears a stale floating session after GPU anchor failure so the next prepare extracts fresh pixels', async () => {
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const selectionMask = buildSelectionMask(width, height);
    const staleHistoryEntryId = 'stale-move-entry';
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionMaskBuildId: 10,
      revision: 10,
      selectionPath: [
        [
          { x: 2, y: 2, type: 'polygonal' as const },
          { x: 10, y: 2, type: 'polygonal' as const },
          { x: 10, y: 10, type: 'polygonal' as const },
          { x: 2, y: 2, type: 'polygonal' as const },
        ],
      ],
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    upsertTestFloatingSession({
      layerId: 'layerA',
      selectionMask,
      offsetX: 5,
      offsetY: 3,
      ownerTool: 'move',
      canvasWidth: width,
      canvasHeight: height,
      historyEntryId: staleHistoryEntryId,
    });
    const prepareMoveSelectionGpuPreview = vi.fn(prepareGpuPreviewResult);
    const anchorMoveSelectionGpu = vi.fn<
      [],
      null | { entryId: string; committedTiles: { x: number; y: number }[] }
    >(() => null);
    const discardMoveSelectionGpuCommit = vi.fn(() => ({ rolledBack: true }));
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview,
        renderMoveSelectionGpuPreview: vi.fn(() => true),
        anchorMoveSelectionGpu,
        discardMoveSelectionGpuCommit,
        clearMoveSelectionGpuPreview: vi.fn(),
        saveStrokeToHistory: vi.fn(),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
      })
    );

    act(() => {
      result.current.handleMovePointerDown(9, 7, { ctrlKey: false, pointerId: 501 });
      result.current.handleMovePointerMove(12, 7, { pointerId: 501 });
      result.current.handleMovePointerUp(12, 7, { pointerId: 501 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(anchorMoveSelectionGpu).not.toHaveBeenCalled();

    expect(() =>
      act(() => {
        result.current.finalizeFloatingSelectionSession('test-anchor-failure');
      })
    ).toThrow('Failed to anchor floating move session');

    expect(anchorMoveSelectionGpu).toHaveBeenCalled();
    expect(peekFloatingSelectionSession()).toBeNull();
    expect(discardMoveSelectionGpuCommit).toHaveBeenCalledWith(staleHistoryEntryId);

    prepareMoveSelectionGpuPreview.mockClear();
    anchorMoveSelectionGpu.mockReturnValue({
      entryId: 'move-gpu-entry-after-failure',
      committedTiles: [{ x: 0, y: 0 }],
    });
    act(() => {
      result.current.handleMovePointerDown(9, 7, { ctrlKey: false, pointerId: 502 });
      result.current.handleMovePointerMove(13, 7, { pointerId: 502 });
    });
    await act(async () => {
      await flushAsync(8);
    });
    act(() => {
      result.current.handleMovePointerMove(13, 7, { pointerId: 502 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(prepareMoveSelectionGpuPreview).toHaveBeenCalledTimes(1);
    expect(prepareMoveSelectionGpuPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reuseSourceId: null,
        reuseSourceHasActiveHistory: false,
        historyEntryId: null,
      })
    );
  });
  it('does not commit when the final GPU preview frame fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const width = 32;
    const height = 32;
    const layerA = makeLayerCanvas('layerA', width, height);
    const renderer = { getLayer: vi.fn(() => layerA) } as unknown as LayerRenderer;
    const originalPath = [
      [
        { x: 2, y: 2, type: 'polygonal' as const },
        { x: 10, y: 2, type: 'polygonal' as const },
        { x: 10, y: 10, type: 'polygonal' as const },
        { x: 2, y: 2, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: buildSelectionMask(width, height),
      selectionMaskPending: false,
      selectionPath: originalPath,
      bounds: { x: 2, y: 2, width: 8, height: 8 },
    });
    const clearMoveSelectionGpuPreview = vi.fn();
    const saveStrokeToHistory = vi.fn();
    const markLayerDirty = vi.fn();
    const updateThumbnail = vi.fn();
    const { result } = renderHook(() =>
      useMoveTool({
        layerRendererRef: { current: renderer },
        currentTool: 'move',
        layers: [{ id: 'layerA', visible: true, locked: false, opacity: 100 } as Layer],
        activeLayerId: 'layerA',
        width,
        height,
        setActiveLayer: vi.fn(),
        syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
        captureBeforeImage: vi.fn(async () => undefined),
        discardCapturedStrokeHistory: vi.fn(),
        useGpuSelectionMovePreview: true,
        prepareMoveSelectionGpuPreview: vi.fn(prepareGpuPreviewResult),
        renderMoveSelectionGpuPreview: vi.fn(() => false),
        clearMoveSelectionGpuPreview,
        saveStrokeToHistory,
        markLayerDirty,
        compositeAndRender: vi.fn(),
        updateThumbnail,
      })
    );

    act(() => {
      result.current.handleMovePointerDown(4, 4, { ctrlKey: false, pointerId: 93 });
      result.current.handleMovePointerMove(9, 7, { pointerId: 93 });
    });
    await act(async () => {
      await flushAsync(8);
    });
    act(() => {
      result.current.handleMovePointerUp(9, 7, { pointerId: 93 });
    });
    await act(async () => {
      await flushAsync(8);
    });

    expect(consoleError).toHaveBeenCalledWith(expect.any(Error));
    expect(clearMoveSelectionGpuPreview).toHaveBeenCalledWith(
      [expect.stringContaining('move-selection-')],
      'render-failed'
    );
    expect(saveStrokeToHistory).not.toHaveBeenCalled();
    expect(markLayerDirty).not.toHaveBeenCalled();
    expect(updateThumbnail).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().selectionPath).toStrictEqual(originalPath);
  });
});
