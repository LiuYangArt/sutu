import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { RefObject } from 'react';
import { usePointerHandlers } from '../usePointerHandlers';
import type { ToolType } from '@/stores/tool';
import { useUiInteractionStore } from '@/stores/uiInteraction';

interface HookContext {
  container: HTMLDivElement;
  canvas: HTMLCanvasElement;
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  setPointerCaptureSpy: ReturnType<typeof vi.fn>;
  releasePointerCaptureSpy: ReturnType<typeof vi.fn>;
}

function createNativePointerEvent(
  init: Partial<PointerEvent> & {
    pointerId?: number;
    clientX?: number;
    clientY?: number;
    pointerType?: string;
    pressure?: number;
    isTrusted?: boolean;
  } = {}
): PointerEvent {
  const event = {
    pointerId: init.pointerId ?? 1,
    clientX: init.clientX ?? 12,
    clientY: init.clientY ?? 18,
    pointerType: init.pointerType ?? 'pen',
    pressure: init.pressure ?? 0.5,
    tiltX: init.tiltX ?? 0,
    tiltY: init.tiltY ?? 0,
    twist: init.twist ?? 0,
    button: init.button ?? 0,
    buttons: init.buttons ?? 1,
    isPrimary: init.isPrimary ?? true,
    isTrusted: init.isTrusted ?? true,
    getCoalescedEvents: init.getCoalescedEvents ?? (() => []),
  } as unknown as PointerEvent;
  return event;
}

function createReactPointerEvent(nativeEvent: PointerEvent): React.PointerEvent {
  return {
    pointerId: nativeEvent.pointerId,
    clientX: nativeEvent.clientX,
    clientY: nativeEvent.clientY,
    nativeEvent,
    button: nativeEvent.button,
    buttons: nativeEvent.buttons,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as React.PointerEvent;
}

function createHookContext(): HookContext {
  const container = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  container.appendChild(canvas);
  const setPointerCaptureSpy = vi.fn();
  const releasePointerCaptureSpy = vi.fn();
  const focusSpy = vi.fn();

  Object.assign(container, {
    setPointerCapture: setPointerCaptureSpy,
    releasePointerCapture: releasePointerCaptureSpy,
    focus: focusSpy,
  });
  canvas.getBoundingClientRect = vi.fn(
    () =>
      ({
        left: 0,
        top: 0,
        width: 512,
        height: 512,
        right: 512,
        bottom: 512,
      }) as DOMRect
  );

  return {
    container,
    canvas,
    containerRef: { current: container },
    canvasRef: { current: canvas },
    setPointerCaptureSpy,
    releasePointerCaptureSpy,
  };
}

function createHookParams(ctx: HookContext, tool: ToolType = 'brush') {
  return {
    containerRef: ctx.containerRef,
    canvasRef: ctx.canvasRef,
    layerRendererRef: { current: null },
    useGpuDisplay: false,
    sampleGpuPixelColor: undefined as
      | ((canvasX: number, canvasY: number) => Promise<string | null>)
      | undefined,
    currentTool: tool,
    scale: 1,
    spacePressed: false,
    isPanning: false,
    setIsPanning: vi.fn(),
    panStartRef: { current: null },
    pan: vi.fn(),
    isZoomingRef: { current: false },
    zoomStartRef: { current: null },
    setScale: vi.fn(),
    setBrushColor: vi.fn(),
    width: 512,
    height: 512,
    layers: [{ id: 'layer-1', visible: true }] as Array<{ id: string; visible: boolean }>,
    activeLayerId: 'layer-1',
    captureBeforeImage: vi.fn(async () => undefined),
    initializeBrushStroke: vi.fn(async () => undefined),
    finishCurrentStroke: vi.fn(async () => undefined),
    isSelectionToolActive: false,
    handleSelectionPointerDown: vi.fn(() => false),
    handleSelectionPointerMove: vi.fn(),
    handleSelectionPointerUp: vi.fn(),
    handleMovePointerDown: vi.fn(() => false),
    handleMovePointerMove: vi.fn(() => false),
    handleMovePointerUp: vi.fn(() => false),
    handleGradientPointerDown: vi.fn(() => false),
    handleGradientPointerMove: vi.fn(),
    handleGradientPointerUp: vi.fn(),
    updateShiftLineCursor: vi.fn(),
    lockShiftLine: vi.fn(),
    constrainShiftLinePoint: vi.fn((x: number, y: number) => ({ x, y })),
    usingRawInput: { current: false },
    isDrawingRef: { current: false },
    strokeStateRef: { current: 'idle' },
    pendingPointsRef: { current: [] },
    inputQueueRef: { current: [] },
    pointIndexRef: { current: 0 },
    pendingEndRef: { current: false },
    lastInputPosRef: { current: null },
    latencyProfilerRef: { current: { markInputReceived: vi.fn() } },
    onBeforeCanvasMutation: vi.fn(),
  };
}

function renderPointerHandlers(params: ReturnType<typeof createHookParams>) {
  return renderHook(() =>
    usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
  );
}

function dispatchWindowPointerEvent(
  target: EventTarget,
  type: 'pointerdown' | 'pointerup' | 'pointercancel',
  pointerId: number
): void {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'button', { value: 0 });
  Object.defineProperty(event, 'buttons', { value: type === 'pointerdown' ? 1 : 0 });
  Object.defineProperty(event, 'clientX', { value: 40 });
  Object.defineProperty(event, 'clientY', { value: 40 });
  target.dispatchEvent(event);
}

async function waitForFrame(ms = 24): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('usePointerHandlers', () => {
  beforeEach(() => {
    useUiInteractionStore.getState().resetCanvasInputLock();
  });

  it('captures pointer on canvas container for stroke start', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 21 }));

    act(() => {
      result.current.handlePointerDown(down);
    });

    expect(ctx.setPointerCaptureSpy).toHaveBeenCalledWith(21);
  });

  it('releases capture and finishes stroke on pointer cancel', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 7 }));
    const cancel = createReactPointerEvent(createNativePointerEvent({ pointerId: 7 }));

    act(() => {
      result.current.handlePointerDown(down);
    });
    act(() => {
      result.current.handlePointerCancel(cancel);
    });

    expect(ctx.releasePointerCaptureSpy).toHaveBeenCalledWith(7);
    expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
  });

  it('ignores non-active pointer move events', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 1 }));
    const wrongMove = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 2, clientX: 100, clientY: 100 })
    );
    const rightMove = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 1, clientX: 80, clientY: 80 })
    );

    act(() => {
      result.current.handlePointerDown(down);
    });
    vi.mocked(params.updateShiftLineCursor).mockClear();

    act(() => {
      result.current.handlePointerMove(wrongMove);
    });
    expect(params.updateShiftLineCursor).not.toHaveBeenCalled();

    act(() => {
      result.current.handlePointerMove(rightMove);
    });
    expect(params.updateShiftLineCursor).toHaveBeenCalled();
  });

  it('samples eyedropper continuously on drag', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async (x: number, y: number) => {
      if (x === 12 && y === 18) return '#111111';
      if (x === 80 && y === 80) return '#222222';
      return '#333333';
    });
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 5, clientX: 12, clientY: 18 })
    );
    const move1 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 5,
        clientX: 40,
        clientY: 40,
        pressure: 0.8,
        buttons: 1,
      })
    );
    const move2 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 5,
        clientX: 80,
        clientY: 80,
        pressure: 0.9,
        buttons: 1,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerMove(move1);
      result.current.handlePointerMove(move2);
    });

    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).toHaveBeenCalled();
    expect(sampleGpuPixelColor).toHaveBeenCalledWith(12, 18);
    expect(sampleGpuPixelColor).toHaveBeenCalledWith(80, 80);
    expect(params.setBrushColor).toHaveBeenCalledWith('#111111');
    expect(params.setBrushColor).toHaveBeenLastCalledWith('#222222');
  });

  it('does not sample eyedropper move for mismatched pointer id', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#0f0f0f');
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 6, clientX: 20, clientY: 20 })
    );
    const wrongMove = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 7,
        clientX: 80,
        clientY: 80,
        pressure: 0.9,
        buttons: 1,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    sampleGpuPixelColor.mockClear();
    vi.mocked(params.setBrushColor).mockClear();

    act(() => {
      result.current.handlePointerMove(wrongMove);
    });

    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).not.toHaveBeenCalled();
    expect(params.setBrushColor).not.toHaveBeenCalled();
  });

  it('does not sample eyedropper while pointer is hovering', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#101010');
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 8, clientX: 30, clientY: 30 })
    );
    const hoverMove = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 8, clientX: 60, clientY: 60, pressure: 0, buttons: 0 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    sampleGpuPixelColor.mockClear();
    vi.mocked(params.setBrushColor).mockClear();

    act(() => {
      result.current.handlePointerMove(hoverMove);
    });

    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).not.toHaveBeenCalled();
    expect(params.setBrushColor).not.toHaveBeenCalled();
  });

  it('deduplicates eyedropper sampling for identical pixel moves', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#abcdef');
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 9, clientX: 70, clientY: 70 })
    );
    const sameMove = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 9,
        clientX: 70,
        clientY: 70,
        pressure: 0.9,
        buttons: 1,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    sampleGpuPixelColor.mockClear();
    vi.mocked(params.setBrushColor).mockClear();

    act(() => {
      result.current.handlePointerMove(sameMove);
    });

    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).not.toHaveBeenCalled();
    expect(params.setBrushColor).not.toHaveBeenCalled();
  });

  it('keeps latest eyedropper point while previous sample is in flight', async () => {
    const ctx = createHookContext();
    let resolveFirstSample: ((value: string | null) => void) | null = null;
    let callIndex = 0;
    const sampleGpuPixelColor = vi.fn((x: number, y: number) => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise<string | null>((resolve) => {
          resolveFirstSample = resolve;
        });
      }
      return Promise.resolve(x === 90 && y === 90 ? '#ff8800' : '#00ff00');
    });
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 10, clientX: 10, clientY: 10 })
    );
    const move1 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 10,
        clientX: 50,
        clientY: 50,
        pressure: 0.9,
        buttons: 1,
      })
    );
    const move2 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 10,
        clientX: 90,
        clientY: 90,
        pressure: 0.9,
        buttons: 1,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerMove(move1);
      result.current.handlePointerMove(move2);
    });

    await act(async () => {
      await waitForFrame();
    });
    expect(sampleGpuPixelColor).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstSample?.('#111111');
      await Promise.resolve();
      await waitForFrame(32);
    });

    expect(sampleGpuPixelColor).toHaveBeenCalledTimes(2);
    expect(sampleGpuPixelColor).toHaveBeenNthCalledWith(2, 90, 90);
    expect(params.setBrushColor).toHaveBeenLastCalledWith('#ff8800');
  });

  it('uses window fallback pointerup to finish active session', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 33 }));

    act(() => {
      result.current.handlePointerDown(down);
    });

    vi.mocked(params.finishCurrentStroke).mockClear();
    ctx.releasePointerCaptureSpy.mockClear();

    const windowPointerUp = new Event('pointerup') as PointerEvent;
    Object.defineProperty(windowPointerUp, 'pointerId', { value: 33 });
    Object.defineProperty(windowPointerUp, 'button', { value: 0 });
    Object.defineProperty(windowPointerUp, 'buttons', { value: 0 });
    Object.defineProperty(windowPointerUp, 'clientX', { value: 20 });
    Object.defineProperty(windowPointerUp, 'clientY', { value: 20 });

    act(() => {
      window.dispatchEvent(windowPointerUp);
    });

    expect(ctx.releasePointerCaptureSpy).toHaveBeenCalledWith(33);
    expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
  });

  it('ignores pointerdown when canvas input is locked by toolbar interaction', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 9 }));

    useUiInteractionStore.getState().acquireCanvasInputLock();

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(ctx.setPointerCaptureSpy).not.toHaveBeenCalled();
    expect(params.onBeforeCanvasMutation).not.toHaveBeenCalled();
    expect(params.captureBeforeImage).not.toHaveBeenCalled();
    expect(params.initializeBrushStroke).not.toHaveBeenCalled();
  });

  it('locks canvas input for non-canvas pointerdown and unlocks on pointerup', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    renderPointerHandlers(params);

    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(false);

    act(() => {
      dispatchWindowPointerEvent(document.body, 'pointerdown', 77);
    });
    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(true);

    act(() => {
      dispatchWindowPointerEvent(document.body, 'pointerup', 77);
    });
    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(false);
  });
});
