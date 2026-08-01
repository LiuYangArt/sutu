import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { RefObject } from 'react';
import { usePointerHandlers } from '../usePointerHandlers';
import type { BrushLineMode, EyedropperSampleSize, ToolType } from '@/stores/tool';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';

interface HookContext {
  container: HTMLDivElement;
  canvas: HTMLCanvasElement;
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  setPointerCaptureSpy: ReturnType<typeof vi.fn>;
  releasePointerCaptureSpy: ReturnType<typeof vi.fn>;
}

function dispatchShiftKey(type: 'keydown' | 'keyup'): void {
  window.dispatchEvent(
    new KeyboardEvent(type, {
      key: 'Shift',
      bubbles: true,
      cancelable: true,
    })
  );
}

function createNativePointerEvent(
  init: Partial<PointerEvent> & {
    pointerId?: number;
    clientX?: number;
    clientY?: number;
    pointerType?: string;
    pressure?: number;
    shiftKey?: boolean;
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
    shiftKey: init.shiftKey ?? false,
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
      | ((
          canvasX: number,
          canvasY: number,
          sampleSize: EyedropperSampleSize
        ) => Promise<string | null>)
      | undefined,
    exportGpuFlattenedImageData: undefined as (() => Promise<ImageData | null>) | undefined,
    currentTool: tool,
    eyedropperSampleSize: 1 as EyedropperSampleSize,
    scale: 1,
    spacePressedRef: { current: false },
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
    abortCurrentStroke: vi.fn(async () => undefined),
    getLastStrokeSplineBrushSnapshot: vi.fn(() => ({
      size: 12,
      flow: 1,
      opacity: 1,
      hardness: 100,
      maskType: 'gaussian',
      spacing: 0.1,
      roundness: 100,
      angle: 0,
      color: '#000000',
      backgroundColor: '#ffffff',
      pressureSizeEnabled: true,
      pressureFlowEnabled: true,
      pressureOpacityEnabled: true,
      maxBrushSpeedPxPerMs: 20,
      brushSpeedSmoothingSamples: 3,
      pressureInputGuaranteesDab: false,
      pressureCurve: 'linear',
      texture: null,
      shapeDynamicsEnabled: false,
      scatterEnabled: false,
      colorDynamicsEnabled: false,
      wetEdgeEnabled: false,
      wetEdge: 0,
      buildupEnabled: false,
      transferEnabled: false,
      textureEnabled: false,
      noiseEnabled: false,
      dualBrushEnabled: false,
      strokeCompositeMode: 'paint',
    })),
    startLastStrokeSplineSession: vi.fn(async () => true),
    isLastStrokeSplineEditingActive: vi.fn(() => false),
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
    getShiftLineAnchor: vi.fn((): { x: number; y: number; pressure: number } | null => null),
    lineMode: 'ruler' as BrushLineMode,
    usingRawInput: { current: false },
    isDrawingRef: { current: false },
    strokeStateRef: { current: 'idle' },
    pendingPointsRef: {
      current: [] as Array<{ x: number; y: number; pressure: number; [key: string]: unknown }>,
    },
    inputQueueRef: {
      current: [] as Array<{ x: number; y: number; pressure: number; [key: string]: unknown }>,
    },
    pointIndexRef: { current: 0 },
    pendingEndRef: { current: false },
    lastInputPosRef: { current: null },
    latencyProfilerRef: { current: { markInputReceived: vi.fn() } },
    onBeforeCanvasMutation: vi.fn(),
    splineHoldDurationMs: undefined as number | undefined,
  };
}

function renderPointerHandlers(params: ReturnType<typeof createHookParams>) {
  return renderHook(() =>
    usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
  );
}

function dispatchWindowPointerEvent(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  pointerId: number,
  options: { clientX?: number; clientY?: number; pressure?: number; buttons?: number } = {}
): void {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'button', { value: 0 });
  Object.defineProperty(event, 'buttons', {
    value: options.buttons ?? (type === 'pointerdown' ? 1 : 0),
  });
  Object.defineProperty(event, 'pressure', { value: options.pressure ?? 0 });
  Object.defineProperty(event, 'clientX', { value: options.clientX ?? 40 });
  Object.defineProperty(event, 'clientY', { value: options.clientY ?? 40 });
  Object.defineProperty(event, 'getCoalescedEvents', { value: () => [] });
  target.dispatchEvent(event);
}

async function waitForFrame(ms = 24): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('usePointerHandlers', () => {
  beforeEach(() => {
    useDocumentStore.getState().reset();
    useViewportStore.setState({
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      skysphereViewMode: 'plane',
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
    });
    useUiInteractionStore.getState().resetCanvasInputLock();
    dispatchShiftKey('keyup');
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

  it('starts panning from the synchronous Space state without starting a brush stroke', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderPointerHandlers(params);

    params.spacePressedRef.current = true;
    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 22, clientX: 48, clientY: 64 })
        )
      );
      await Promise.resolve();
    });

    expect(params.setIsPanning).toHaveBeenCalledWith(true);
    expect(params.panStartRef.current).toEqual({ x: 48, y: 64 });
    expect(params.captureBeforeImage).not.toHaveBeenCalled();
    expect(params.initializeBrushStroke).not.toHaveBeenCalled();
  });

  it('keeps a Space pan owned until pointerup after Space is released', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderPointerHandlers(params);

    params.spacePressedRef.current = true;
    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 23, clientX: 40, clientY: 50 })
        )
      );
      await Promise.resolve();
    });

    params.spacePressedRef.current = false;
    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 23,
            clientX: 55,
            clientY: 70,
            type: 'pointermove',
            buttons: 1,
          })
        )
      );
    });

    expect(params.pan).toHaveBeenCalledWith(15, 20);
    expect(params.initializeBrushStroke).not.toHaveBeenCalled();

    act(() => {
      result.current.handlePointerUp(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 23,
            clientX: 55,
            clientY: 70,
            type: 'pointerup',
            pressure: 0,
            buttons: 0,
          })
        )
      );
    });

    expect(params.setIsPanning).toHaveBeenLastCalledWith(false);
    expect(params.panStartRef.current).toBeNull();
  });

  it('blocks normal pointer consumption while spline editing is active', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.isLastStrokeSplineEditingActive = vi.fn(() => true);

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 31 }));

    act(() => {
      result.current.handlePointerDown(down);
    });

    expect(params.captureBeforeImage).not.toHaveBeenCalled();
    expect(params.initializeBrushStroke).not.toHaveBeenCalled();
    expect(params.startLastStrokeSplineSession).not.toHaveBeenCalled();
  });

  it('converts to spline session after 1s hold on last stroke', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      const { result } = renderPointerHandlers(params);

      act(() => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 99,
              clientX: 120,
              clientY: 140,
              timeStamp: 0,
            })
          )
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(1050);
        await Promise.resolve();
      });

      expect(params.abortCurrentStroke).toHaveBeenCalledTimes(1);
      expect(params.startLastStrokeSplineSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps 1s hold trigger with small pointer jitter', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      const { result } = renderPointerHandlers(params);

      act(() => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 109,
              clientX: 160,
              clientY: 180,
              timeStamp: 0,
            })
          )
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(420);
        await Promise.resolve();
      });

      act(() => {
        result.current.handlePointerMove(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 109,
              clientX: 163,
              clientY: 182,
              pressure: 0.5,
              buttons: 1,
              timeStamp: 420,
            })
          )
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(700);
        await Promise.resolve();
      });

      expect(params.abortCurrentStroke).toHaveBeenCalledTimes(1);
      expect(params.startLastStrokeSplineSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses configured spline hold duration when provided by settings', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      params.splineHoldDurationMs = 1600;
      const { result } = renderPointerHandlers(params);

      act(() => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 209,
              clientX: 120,
              clientY: 140,
              timeStamp: 0,
            })
          )
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(1050);
        await Promise.resolve();
      });
      expect(params.startLastStrokeSplineSession).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(700);
        await Promise.resolve();
      });
      expect(params.abortCurrentStroke).toHaveBeenCalledTimes(1);
      expect(params.startLastStrokeSplineSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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

  it.each(['mouse', 'pen'] as const)(
    'samples eyedropper continuously during %s drag when move contact fields are zero',
    async (pointerType) => {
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
        createNativePointerEvent({ pointerId: 5, pointerType, clientX: 12, clientY: 18 })
      );
      const move1 = createReactPointerEvent(
        createNativePointerEvent({
          pointerId: 5,
          pointerType,
          clientX: 40,
          clientY: 40,
          pressure: 0,
          buttons: 0,
        })
      );
      const move2 = createReactPointerEvent(
        createNativePointerEvent({
          pointerId: 5,
          pointerType,
          clientX: 80,
          clientY: 80,
          pressure: 0,
          buttons: 0,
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
      expect(sampleGpuPixelColor).toHaveBeenCalledWith(12, 18, 1);
      expect(sampleGpuPixelColor).toHaveBeenCalledWith(80, 80, 1);
      expect(params.setBrushColor).toHaveBeenCalledWith('#111111');
      expect(params.setBrushColor).toHaveBeenLastCalledWith('#222222');
    }
  );

  it('keeps the eyedropper session active when sampling callbacks change after a color commit', async () => {
    const ctx = createHookContext();
    let sampledColor = '#111111';
    const sampleGpuPixelColor = async () => sampledColor;
    const firstSetBrushColor = vi.fn();
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;
    params.setBrushColor = firstSetBrushColor;

    const { result, rerender } = renderHook(
      ({ sampleColor, commitColor }) =>
        usePointerHandlers({
          ...params,
          sampleGpuPixelColor: sampleColor,
          setBrushColor: commitColor,
        } as unknown as Parameters<typeof usePointerHandlers>[0]),
      {
        initialProps: {
          sampleColor: sampleGpuPixelColor,
          commitColor: firstSetBrushColor,
        },
      }
    );

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 25, clientX: 12, clientY: 18 })
        )
      );
      await Promise.resolve();
    });

    expect(firstSetBrushColor).toHaveBeenCalledWith('#111111');

    const secondSetBrushColor = vi.fn();
    const nextSampleGpuPixelColor = async () => sampledColor;
    rerender({
      sampleColor: nextSampleGpuPixelColor,
      commitColor: secondSetBrushColor,
    });
    sampledColor = '#222222';

    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 25,
            clientX: 80,
            clientY: 80,
            pressure: 0,
            buttons: 0,
          })
        )
      );
    });
    await act(async () => {
      await waitForFrame();
    });

    expect(secondSetBrushColor).toHaveBeenLastCalledWith('#222222');
  });

  it('passes eyedropper sample size into GPU sampling', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#444444');
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;
    params.eyedropperSampleSize = 5;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 15, clientX: 24, clientY: 28 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(sampleGpuPixelColor).toHaveBeenCalledWith(24, 28, 5);
    expect(params.setBrushColor).toHaveBeenCalledWith('#444444');
  });
  it('uses flattened GPU export when direct GPU eyedropper sampling misses', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => null);
    const flattenedImage = new ImageData(512, 512);
    const index = (28 * 512 + 24) * 4;
    flattenedImage.data[index] = 0x12;
    flattenedImage.data[index + 1] = 0x34;
    flattenedImage.data[index + 2] = 0x56;
    flattenedImage.data[index + 3] = 255;
    const exportGpuFlattenedImageData = vi.fn(async () => flattenedImage);
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype as any, 'getContext')
      .mockImplementation(() => ({
        putImageData: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0x12, 0x34, 0x56, 255]) })),
      }));
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;
    params.exportGpuFlattenedImageData = exportGpuFlattenedImageData;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 16, clientX: 24, clientY: 28 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(sampleGpuPixelColor).toHaveBeenCalledWith(24, 28, 1);
    expect(exportGpuFlattenedImageData).toHaveBeenCalledTimes(1);
    expect(params.setBrushColor).toHaveBeenCalledWith('#123456');
    getContextSpy.mockRestore();
  });

  it('projects eyedropper screen clicks to skysphere document texels', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#445566');
    const params = createHookParams(ctx, 'eyedropper');
    params.width = 2048;
    params.height = 1024;
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;
    useDocumentStore.getState().setDocumentKind('skysphere');
    useViewportStore.setState({
      skysphereViewMode: 'sphere',
      skysphereCamera: { yaw: Math.PI / 2, pitch: 0, fovDegrees: 55 },
    });
    ctx.canvas.width = 2048;
    ctx.canvas.height = 1024;
    ctx.canvas.getBoundingClientRect = vi.fn(
      () =>
        ({
          left: 100,
          top: 50,
          width: 512,
          height: 256,
          right: 612,
          bottom: 306,
        }) as DOMRect
    );

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 17, clientX: 356, clientY: 178 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(sampleGpuPixelColor).toHaveBeenCalledWith(1536, 512, 1);
    expect(params.setBrushColor).toHaveBeenCalledWith('#445566');
  });

  it('averages canvas pixels for eyedropper sample size', async () => {
    const ctx = createHookContext();
    const pixels = new Uint8ClampedArray([
      0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0,
      0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255,
    ]);
    const getImageData = vi.fn(() => ({ data: pixels }));
    const getContextSpy = vi
      .spyOn(ctx.canvas as unknown as { getContext: () => unknown }, 'getContext')
      .mockImplementation(() => ({ getImageData }));

    const params = createHookParams(ctx, 'eyedropper');
    params.width = 3;
    params.height = 3;
    params.eyedropperSampleSize = 3;

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 16, clientX: 1, clientY: 1 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(getImageData).toHaveBeenCalledWith(0, 0, 3, 3);
    expect(params.setBrushColor).toHaveBeenCalledWith('#1c1c1c');
    getContextSpy.mockRestore();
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
    const hoverMove = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 8, clientX: 60, clientY: 60, pressure: 0, buttons: 0 })
    );

    act(() => {
      result.current.handlePointerMove(hoverMove);
    });

    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).not.toHaveBeenCalled();
    expect(params.setBrushColor).not.toHaveBeenCalled();
  });

  it('continues eyedropper sampling through window fallback outside the canvas', async () => {
    const ctx = createHookContext();
    const sampleGpuPixelColor = vi.fn(async () => '#303030');
    const params = createHookParams(ctx, 'eyedropper');
    params.useGpuDisplay = true;
    params.sampleGpuPixelColor = sampleGpuPixelColor;

    const { result } = renderPointerHandlers(params);
    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 19, clientX: 20, clientY: 20 })
        )
      );
      await Promise.resolve();
    });
    sampleGpuPixelColor.mockClear();
    vi.mocked(params.setBrushColor).mockClear();

    act(() => {
      dispatchWindowPointerEvent(window, 'pointermove', 19, {
        clientX: 90,
        clientY: 90,
        pressure: 0,
        buttons: 0,
      });
    });
    await act(async () => {
      await waitForFrame();
    });

    expect(sampleGpuPixelColor).toHaveBeenCalledWith(90, 90, 1);
    expect(params.setBrushColor).toHaveBeenLastCalledWith('#303030');
  });

  it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'blur'] as const)(
    'stops eyedropper sampling after %s',
    async (endReason) => {
      const ctx = createHookContext();
      const sampleGpuPixelColor = vi.fn(async () => '#202020');
      const params = createHookParams(ctx, 'eyedropper');
      params.useGpuDisplay = true;
      params.sampleGpuPixelColor = sampleGpuPixelColor;

      const { result } = renderPointerHandlers(params);
      const down = createReactPointerEvent(
        createNativePointerEvent({ pointerId: 18, clientX: 20, clientY: 20 })
      );
      const end = createReactPointerEvent(
        createNativePointerEvent({
          pointerId: 18,
          clientX: 20,
          clientY: 20,
          pressure: 0,
          buttons: 0,
          type: endReason === 'blur' ? 'pointercancel' : endReason,
        })
      );
      const moveAfterEnd = createReactPointerEvent(
        createNativePointerEvent({
          pointerId: 18,
          clientX: 90,
          clientY: 90,
          pressure: 0,
          buttons: 0,
        })
      );

      await act(async () => {
        result.current.handlePointerDown(down);
        await Promise.resolve();
      });

      act(() => {
        if (endReason === 'pointerup') {
          result.current.handlePointerUp(end);
        } else if (endReason === 'blur') {
          window.dispatchEvent(new Event('blur'));
        } else if (endReason === 'lostpointercapture') {
          dispatchWindowPointerEvent(window, 'lostpointercapture', 18);
        } else {
          result.current.handlePointerCancel(end);
        }
      });
      sampleGpuPixelColor.mockClear();
      vi.mocked(params.setBrushColor).mockClear();

      act(() => {
        result.current.handlePointerMove(moveAfterEnd);
      });
      await act(async () => {
        await waitForFrame();
      });

      expect(sampleGpuPixelColor).not.toHaveBeenCalled();
      expect(params.setBrushColor).not.toHaveBeenCalled();
    }
  );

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
    expect(sampleGpuPixelColor).toHaveBeenNthCalledWith(2, 90, 90, 1);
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

  it('blocks pointerdown after a canvas input boundary acquires the global lock', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const boundary = document.createElement('div');
    boundary.dataset.canvasInputBoundary = 'true';
    ctx.container.append(boundary);
    document.body.append(ctx.container);
    const { result, unmount } = renderPointerHandlers(params);
    const down = createReactPointerEvent(createNativePointerEvent({ pointerId: 9 }));

    try {
      act(() => {
        dispatchWindowPointerEvent(boundary, 'pointerdown', 9, { buttons: 1 });
      });
      expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(true);

      await act(async () => {
        result.current.handlePointerDown(down);
        await Promise.resolve();
      });

      expect(ctx.setPointerCaptureSpy).not.toHaveBeenCalled();
      expect(params.onBeforeCanvasMutation).not.toHaveBeenCalled();
      expect(params.captureBeforeImage).not.toHaveBeenCalled();
      expect(params.initializeBrushStroke).not.toHaveBeenCalled();
    } finally {
      act(() => {
        dispatchWindowPointerEvent(boundary, 'pointerup', 9);
      });
      unmount();
      ctx.container.remove();
    }
  });

  it('builds classic Shift+Click segment on pointerup with pressure interpolation', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 20,
      y: 30,
      pressure: 0.25,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 12,
        clientX: 120,
        clientY: 160,
        pressure: 0.8,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 12,
        clientX: 120,
        clientY: 160,
        pressure: 0.8,
        buttons: 0,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    act(() => {
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.x).toBe(20);
    expect(first.y).toBe(30);
    expect(first.pressure).toBeCloseTo(0.25, 4);
    expect(second.x).toBe(120);
    expect(second.y).toBe(160);
    expect(second.pressure).toBeCloseTo(0.8, 4);
    expect(params.lockShiftLine).not.toHaveBeenCalled();
  });

  it('keeps classic Shift+Click segment available when Shift keyup happens before pointerup', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 25,
      y: 35,
      pressure: 0.22,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 77,
        clientX: 120,
        clientY: 160,
        pressure: 0.75,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 77,
        clientX: 120,
        clientY: 160,
        pressure: 0.75,
        buttons: 0,
        shiftKey: false,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      dispatchShiftKey('keyup');
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.x).toBe(25);
    expect(first.y).toBe(35);
    expect(second.x).toBe(120);
    expect(second.y).toBe(160);
  });

  it('does not retroactively build classic Shift segment when Shift keydown arrives after pointerdown', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 35,
      y: 45,
      pressure: 0.28,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 78,
        clientX: 140,
        clientY: 180,
        pressure: 0.72,
        shiftKey: false,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 78,
        clientX: 140,
        clientY: 180,
        pressure: 0.72,
        buttons: 0,
        shiftKey: false,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      dispatchShiftKey('keydown');
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(1);
    const only = params.pendingPointsRef.current[0]!;
    expect(only.x).toBe(140);
    expect(only.y).toBe(180);
  });

  it('keeps classic Shift+Click segment stable when move jitter stays below threshold', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 50,
      y: 60,
      pressure: 0.35,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 31,
        clientX: 200,
        clientY: 220,
        pressure: 0.7,
        shiftKey: true,
      })
    );
    const jitterMove = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 31,
        clientX: 202,
        clientY: 221,
        pressure: 0.7,
        buttons: 1,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 31,
        clientX: 200,
        clientY: 220,
        pressure: 0.7,
        buttons: 0,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    act(() => {
      result.current.handlePointerMove(jitterMove);
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.x).toBe(50);
    expect(first.y).toBe(60);
    expect(second.x).toBe(200);
    expect(second.y).toBe(220);
  });

  it('extends classic Shift drag after axis-lock threshold is crossed', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 70,
      y: 80,
      pressure: 0.4,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 32,
        clientX: 200,
        clientY: 220,
        pressure: 0.7,
        shiftKey: true,
      })
    );
    const jitterMove = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 32,
        clientX: 206,
        clientY: 224,
        pressure: 0.7,
        buttons: 1,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 32,
        clientX: 206,
        clientY: 224,
        pressure: 0.7,
        buttons: 0,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    act(() => {
      result.current.handlePointerMove(jitterMove);
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(4);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    const third = params.pendingPointsRef.current[2]!;
    const fourth = params.pendingPointsRef.current[3]!;
    expect(first.x).toBe(70);
    expect(first.y).toBe(80);
    expect(second.x).toBe(200);
    expect(second.y).toBe(220);
    expect(third.x).toBe(206);
    expect(third.y).toBe(220);
    expect(fourth.x).toBe(206);
    expect(fourth.y).toBe(220);
  });

  it('keeps classic drag axis constrained when pointer returns near down point after threshold', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 120,
      y: 140,
      pressure: 0.45,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 35,
        clientX: 300,
        clientY: 300,
        pressure: 0.7,
        shiftKey: true,
      })
    );
    const jitterMoveNearCancel = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 35,
        clientX: 287,
        clientY: 293,
        pressure: 0.7,
        buttons: 1,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 35,
        clientX: 300,
        clientY: 300,
        pressure: 0.7,
        buttons: 0,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    act(() => {
      result.current.handlePointerMove(jitterMoveNearCancel);
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(4);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    const third = params.pendingPointsRef.current[2]!;
    const fourth = params.pendingPointsRef.current[3]!;
    expect(first.x).toBe(120);
    expect(first.y).toBe(140);
    expect(second.x).toBe(300);
    expect(second.y).toBe(300);
    expect(third.x).toBe(287);
    expect(third.y).toBe(300);
    expect(fourth.x).toBe(300);
    expect(fourth.y).toBe(300);
  });

  it('treats classic pointerup displacement above threshold as drag even when move samples are missing', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 40,
      y: 50,
      pressure: 0.3,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 66,
        clientX: 100,
        clientY: 100,
        pressure: 0.65,
        shiftKey: true,
      })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 66,
        clientX: 130,
        clientY: 120,
        pressure: 0.65,
        buttons: 0,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerUp(up);
    });

    expect(params.pendingPointsRef.current).toHaveLength(3);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    const tail = params.pendingPointsRef.current[2]!;
    expect(first.x).toBe(40);
    expect(first.y).toBe(50);
    expect(second.x).toBe(100);
    expect(second.y).toBe(100);
    expect(tail.x).toBe(130);
    expect(tail.y).toBe(100);
  });

  it('builds classic initial segment immediately on pointerdown when Shift and anchor are available', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 30,
      y: 40,
      pressure: 0.2,
    });

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 160,
        clientY: 190,
        pressure: 0.68,
        shiftKey: true,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.x).toBe(30);
    expect(first.y).toBe(40);
    expect(second.x).toBe(160);
    expect(second.y).toBe(190);
  });

  it('locks classic Shift+Drag axis by initial direction and keeps it stable', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue(null);

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 44,
        clientX: 100,
        clientY: 100,
        pressure: 0.6,
        shiftKey: true,
      })
    );
    const move1 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 44,
        clientX: 112,
        clientY: 104,
        pressure: 0.6,
        buttons: 1,
        shiftKey: false,
      })
    );
    const move2 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 44,
        clientX: 118,
        clientY: 140,
        pressure: 0.6,
        buttons: 1,
        shiftKey: false,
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

    expect(params.pendingPointsRef.current.length).toBeGreaterThanOrEqual(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.y).toBe(100);
    expect(second.y).toBe(100);
  });

  it('cancels classic Shift+Drag axis constraint immediately after Shift keyup', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue(null);

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 55,
        clientX: 200,
        clientY: 200,
        pressure: 0.7,
        shiftKey: true,
      })
    );
    const moveWhileShift = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 55,
        clientX: 220,
        clientY: 206,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );
    const moveAfterShiftRelease = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 55,
        clientX: 230,
        clientY: 220,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerMove(moveWhileShift);
    });

    const constrainedPoint = params.pendingPointsRef.current[1]!;
    expect(constrainedPoint.y).toBe(200);

    act(() => {
      dispatchShiftKey('keyup');
      result.current.handlePointerMove(moveAfterShiftRelease);
    });

    const unconstrainedPoint = params.pendingPointsRef.current[2]!;
    expect(unconstrainedPoint.x).toBe(230);
    expect(unconstrainedPoint.y).toBe(220);
  });

  it('activates classic axis lock when Shift is pressed mid-stroke and releases on keyup', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue(null);

    const { result } = renderPointerHandlers(params);
    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 100,
        clientY: 100,
        pressure: 0.7,
        shiftKey: false,
      })
    );
    const moveFree = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 120,
        clientY: 108,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );
    const moveWhileShift1 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 136,
        clientY: 114,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );
    const moveWhileShift2 = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 142,
        clientY: 150,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );
    const moveAfterRelease = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 88,
        clientX: 150,
        clientY: 125,
        pressure: 0.7,
        buttons: 1,
        shiftKey: false,
      })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerMove(moveFree);
      dispatchShiftKey('keydown');
      result.current.handlePointerMove(moveWhileShift1);
      result.current.handlePointerMove(moveWhileShift2);
      dispatchShiftKey('keyup');
      result.current.handlePointerMove(moveAfterRelease);
    });

    expect(params.pendingPointsRef.current.length).toBeGreaterThanOrEqual(5);
    const freePoint = params.pendingPointsRef.current[1]!;
    const constrainedPoint1 = params.pendingPointsRef.current[2]!;
    const constrainedPoint2 = params.pendingPointsRef.current[3]!;
    const freeAfterRelease = params.pendingPointsRef.current[4]!;
    expect(freePoint.y).toBe(108);
    expect(constrainedPoint1.y).toBe(108);
    expect(constrainedPoint2.y).toBe(108);
    expect(freeAfterRelease.y).toBe(125);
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

  it('drops tiny stationary pointerevent moves until displacement crosses release threshold', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderPointerHandlers(params);

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 9,
            clientX: 100,
            clientY: 100,
            pressure: 0.2,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 9,
            clientX: 100.1,
            clientY: 100,
            pressure: 0.2,
            buttons: 1,
            type: 'pointermove',
          })
        )
      );
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 9,
            clientX: 100.36,
            clientY: 100,
            pressure: 0.2,
            buttons: 1,
            type: 'pointermove',
          })
        )
      );
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const releasedPoint = params.pendingPointsRef.current[1]!;
    expect(releasedPoint.x).toBe(100.36);
  });
});
