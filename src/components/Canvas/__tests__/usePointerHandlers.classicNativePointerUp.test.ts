import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode, ToolType } from '@/stores/tool';

const ingressMocks = vi.hoisted(() => {
  return {
    consumeNativeRoutedPoints: vi.fn(),
    discardNativeRoutedPoints: vi.fn(),
    endUnifiedStroke: vi.fn(),
    armStaleTailIsolation: vi.fn(),
    routePointerIngressPoints: vi.fn(),
    getCursorSnapshot: vi.fn(),
    resetUnifiedIngress: vi.fn(),
  };
});

vi.mock('../useUnifiedInputIngress', () => {
  return {
    useUnifiedInputIngress: () => ({
      consumeNativeRoutedPoints: ingressMocks.consumeNativeRoutedPoints,
      discardNativeRoutedPoints: ingressMocks.discardNativeRoutedPoints,
      endUnifiedStroke: ingressMocks.endUnifiedStroke,
      armStaleTailIsolation: ingressMocks.armStaleTailIsolation,
      routePointerIngressPoints: ingressMocks.routePointerIngressPoints,
      getCursorSnapshot: ingressMocks.getCursorSnapshot,
      resetUnifiedIngress: ingressMocks.resetUnifiedIngress,
    }),
    createIngressGateStateV3: vi.fn((state: unknown) => state),
  };
});

import { usePointerHandlers } from '../usePointerHandlers';

interface HookContext {
  container: HTMLDivElement;
  canvas: HTMLCanvasElement;
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
}

interface MockNativeIngressPoint {
  seq: number;
  stroke_id: number;
  pointer_id: number;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  x_px: number;
  y_px: number;
  pressure_0_1: number;
  tilt_x_deg: number;
  tilt_y_deg: number;
  rotation_deg: number;
  host_time_us: number;
  device_time_us: number;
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
  return {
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
    type: init.type ?? 'pointermove',
    getCoalescedEvents: init.getCoalescedEvents ?? (() => []),
  } as unknown as PointerEvent;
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
  Object.assign(container, {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
    focus: vi.fn(),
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
  };
}

function createHookParams(ctx: HookContext, tool: ToolType = 'brush') {
  return {
    containerRef: ctx.containerRef,
    canvasRef: ctx.canvasRef,
    layerRendererRef: { current: null },
    useGpuDisplay: false,
    sampleGpuPixelColor: undefined as
      | ((canvasX: number, canvasY: number, sampleSize: number) => Promise<string | null>)
      | undefined,
    currentTool: tool,
    eyedropperSampleSize: 1,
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
  };
}

function makeEmptyNativeBatch() {
  return {
    rawPoints: [],
    events: [],
    cursor: {
      seq: 0,
      bufferEpoch: 0,
      activeStrokeId: null,
      activeSource: null,
    },
    bufferEpoch: 0,
    diagnosticsDelta: {
      mixed_source_reject_count: 0,
      native_down_without_seed_count: 0,
      stroke_tail_drop_count: 0,
      seq_rewind_recovery_fail_count: 0,
      gesture_block_drop_count: 0,
    },
  };
}

function makeNativePoint(
  partial: Partial<MockNativeIngressPoint> &
    Pick<MockNativeIngressPoint, 'seq' | 'phase' | 'x_px' | 'y_px'>
): MockNativeIngressPoint {
  return {
    seq: partial.seq,
    stroke_id: partial.stroke_id ?? 88,
    pointer_id: partial.pointer_id ?? 1,
    source: partial.source ?? 'wintab',
    phase: partial.phase,
    x_px: partial.x_px,
    y_px: partial.y_px,
    pressure_0_1: partial.pressure_0_1 ?? 0.7,
    tilt_x_deg: partial.tilt_x_deg ?? 0,
    tilt_y_deg: partial.tilt_y_deg ?? 0,
    rotation_deg: partial.rotation_deg ?? 0,
    host_time_us: partial.host_time_us ?? partial.seq * 1000,
    device_time_us: partial.device_time_us ?? partial.seq * 1000,
  };
}

describe('usePointerHandlers classic/native pointerup', () => {
  beforeEach(() => {
    ingressMocks.consumeNativeRoutedPoints.mockReset();
    ingressMocks.discardNativeRoutedPoints.mockReset();
    ingressMocks.endUnifiedStroke.mockReset();
    ingressMocks.armStaleTailIsolation.mockReset();
    ingressMocks.routePointerIngressPoints.mockReset();
    ingressMocks.getCursorSnapshot.mockReset();
    ingressMocks.resetUnifiedIngress.mockReset();

    ingressMocks.getCursorSnapshot.mockReturnValue({
      seq: 0,
      bufferEpoch: 0,
      activeStrokeId: null,
      activeSource: null,
    });
    ingressMocks.discardNativeRoutedPoints.mockReturnValue({
      rawPoints: [],
      cursor: {
        seq: 0,
        bufferEpoch: 0,
        activeStrokeId: null,
        activeSource: null,
      },
      bufferEpoch: 0,
    });
    ingressMocks.routePointerIngressPoints.mockImplementation(
      (_stage: string, points: unknown[]) => ({
        events: points,
        cursor: {
          seq: 0,
          bufferEpoch: 0,
          activeStrokeId: null,
          activeSource: null,
        },
        diagnosticsDelta: {
          mixed_source_reject_count: 0,
          native_down_without_seed_count: 0,
          stroke_tail_drop_count: 0,
          seq_rewind_recovery_fail_count: 0,
          gesture_block_drop_count: 0,
        },
      })
    );

    useTabletStore.setState({
      backend: 'wintab',
      activeBackend: 'wintab',
      isStreaming: true,
      status: 'Connected',
    });
  });

  it('builds classic Shift+Click segment from native up point when DOM pointerup is offset', async () => {
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerup') {
        return {
          ...makeEmptyNativeBatch(),
          events: [
            makeNativePoint({ seq: 600, phase: 'down', x_px: 380, y_px: 420 }),
            makeNativePoint({ seq: 601, phase: 'move', x_px: 120, y_px: 160 }),
            makeNativePoint({ seq: 602, phase: 'up', x_px: 120, y_px: 160, pressure_0_1: 0 }),
          ],
        };
      }
      return makeEmptyNativeBatch();
    });

    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.lineMode = 'classic';
    vi.mocked(params.getShiftLineAnchor).mockReturnValue({
      x: 20,
      y: 30,
      pressure: 0.25,
    });

    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    const down = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 1,
        clientX: 120,
        clientY: 160,
        pressure: 0.7,
        shiftKey: true,
      })
    );
    const upWithDomOffset = createReactPointerEvent(
      createNativePointerEvent({
        pointerId: 1,
        clientX: 460,
        clientY: 480,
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
      result.current.handlePointerUp(upWithDomOffset);
    });

    expect(params.pendingPointsRef.current).toHaveLength(2);
    const first = params.pendingPointsRef.current[0]!;
    const second = params.pendingPointsRef.current[1]!;
    expect(first.x).toBe(20);
    expect(first.y).toBe(30);
    expect(second.x).toBe(120);
    expect(second.y).toBe(160);
  });

  it('tears down unified ingress stroke on pointerup even when native up is absent', async () => {
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerdown.seed') {
        return {
          ...makeEmptyNativeBatch(),
          events: [makeNativePoint({ seq: 10, phase: 'down', x_px: 120, y_px: 160 })],
        };
      }
      return makeEmptyNativeBatch();
    });

    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 3,
            clientX: 120,
            clientY: 160,
            pressure: 0.4,
          })
        )
      );
      await Promise.resolve();
    });

    act(() => {
      params.isDrawingRef.current = true;
      params.strokeStateRef.current = 'active';
      result.current.handlePointerUp(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 3,
            clientX: 122,
            clientY: 162,
            pressure: 0,
            buttons: 0,
            type: 'pointerup',
          })
        )
      );
    });

    expect(ingressMocks.endUnifiedStroke).toHaveBeenCalledWith(
      'pointerup.complete',
      expect.objectContaining({
        teardown_reason: 'pointerup_complete',
        teardown_trigger: 'pointerup',
      })
    );
  });

  it('forwards selection pointerup once and ignores trailing lostpointercapture', async () => {
    ingressMocks.consumeNativeRoutedPoints.mockReturnValue(makeEmptyNativeBatch());
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'lasso');
    params.isSelectionToolActive = true;
    vi.mocked(params.handleSelectionPointerDown).mockReturnValue(true);

    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );
    const down = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 27, type: 'pointerdown' })
    );
    const up = createReactPointerEvent(
      createNativePointerEvent({ pointerId: 27, type: 'pointerup', buttons: 0, pressure: 0 })
    );

    await act(async () => {
      result.current.handlePointerDown(down);
      await Promise.resolve();
    });
    act(() => {
      result.current.handlePointerUp(up);
      result.current.handlePointerCancel(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 27,
            type: 'lostpointercapture',
            buttons: 0,
            pressure: 0,
          })
        )
      );
    });

    expect(params.handleSelectionPointerUp).toHaveBeenCalledTimes(1);
    expect(params.handleSelectionPointerUp).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      { reason: 'pointerup', pointerId: 27 }
    );
  });

  it('tears down unified ingress stroke with pointercancel stage', async () => {
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerdown.seed') {
        return {
          ...makeEmptyNativeBatch(),
          events: [makeNativePoint({ seq: 20, phase: 'down', x_px: 120, y_px: 160 })],
        };
      }
      return makeEmptyNativeBatch();
    });

    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 4,
            clientX: 120,
            clientY: 160,
            pressure: 0.4,
          })
        )
      );
      await Promise.resolve();
    });

    act(() => {
      params.isDrawingRef.current = true;
      params.strokeStateRef.current = 'active';
      result.current.handlePointerCancel(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 4,
            clientX: 122,
            clientY: 162,
            pressure: 0,
            buttons: 0,
            type: 'pointercancel',
          })
        )
      );
    });

    expect(ingressMocks.endUnifiedStroke).toHaveBeenCalledWith(
      'pointercancel.complete',
      expect.objectContaining({
        teardown_reason: 'pointercancel_complete',
        teardown_trigger: 'pointercancel',
      })
    );
  });

  it('tears down unified ingress stroke with lostpointercapture stage', async () => {
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerdown.seed') {
        return {
          ...makeEmptyNativeBatch(),
          events: [makeNativePoint({ seq: 30, phase: 'down', x_px: 120, y_px: 160 })],
        };
      }
      return makeEmptyNativeBatch();
    });

    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 5,
            clientX: 120,
            clientY: 160,
            pressure: 0.4,
          })
        )
      );
      await Promise.resolve();
    });

    act(() => {
      params.isDrawingRef.current = true;
      params.strokeStateRef.current = 'active';
      result.current.handlePointerCancel(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 5,
            clientX: 122,
            clientY: 162,
            pressure: 0,
            buttons: 0,
            type: 'lostpointercapture',
          })
        )
      );
    });

    expect(ingressMocks.endUnifiedStroke).toHaveBeenCalledWith(
      'lostpointercapture.complete',
      expect.objectContaining({
        teardown_reason: 'lostpointercapture_complete',
        teardown_trigger: 'lostpointercapture',
      })
    );
  });

  it('does not run rebase when contact move repeatedly has no new native seq', async () => {
    const seedPoint = makeNativePoint({ seq: 300, phase: 'down', x_px: 120, y_px: 160 });
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerdown.seed') {
        return {
          ...makeEmptyNativeBatch(),
          events: [seedPoint],
        };
      }
      return makeEmptyNativeBatch();
    });
    ingressMocks.getCursorSnapshot.mockReturnValue({
      seq: 300,
      bufferEpoch: 0,
      activeStrokeId: seedPoint.stroke_id,
      activeSource: seedPoint.source,
    });

    useTabletStore.setState({
      currentPoint: {
        seq: 300,
        stroke_id: seedPoint.stroke_id,
        pointer_id: seedPoint.pointer_id,
        device_id: 'd1',
        source: 'wintab',
        phase: 'move',
        x_px: 120,
        y_px: 160,
        pressure_0_1: 0.5,
        tilt_x_deg: 0,
        tilt_y_deg: 0,
        rotation_deg: 0,
        host_time_us: 300_000,
        device_time_us: 300_000,
        x: 120,
        y: 160,
        pressure: 0.5,
        tilt_x: 0,
        tilt_y: 0,
        rotation: 0,
        timestamp_ms: 300,
      },
    });

    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: seedPoint.pointer_id,
            clientX: 120,
            clientY: 160,
            pressure: 0.6,
          })
        )
      );
      await Promise.resolve();
    });

    act(() => {
      params.isDrawingRef.current = true;
      params.strokeStateRef.current = 'active';
    });

    for (let i = 0; i < 6; i += 1) {
      act(() => {
        result.current.handlePointerMove(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: seedPoint.pointer_id,
              clientX: 120 + i,
              clientY: 160,
              pressure: 0.7,
              buttons: 1,
            })
          )
        );
      });
    }

    expect(ingressMocks.endUnifiedStroke).not.toHaveBeenCalledWith(
      'pointermove.native_wait.rebase'
    );
    expect(ingressMocks.discardNativeRoutedPoints).not.toHaveBeenCalledWith(
      'pointermove.native_wait.rebase_discard'
    );
  });

  it('respects native wait rebase cooldown and avoids repeated rebase storms', async () => {
    const seedPoint = makeNativePoint({ seq: 700, phase: 'down', x_px: 150, y_px: 190 });
    ingressMocks.consumeNativeRoutedPoints.mockImplementation((stage: string) => {
      if (stage === 'pointerdown.seed') {
        return {
          ...makeEmptyNativeBatch(),
          events: [seedPoint],
        };
      }
      return makeEmptyNativeBatch();
    });
    ingressMocks.getCursorSnapshot.mockReturnValue({
      seq: 0,
      bufferEpoch: 0,
      activeStrokeId: seedPoint.stroke_id,
      activeSource: seedPoint.source,
    });

    useTabletStore.setState({
      currentPoint: {
        seq: 800,
        stroke_id: seedPoint.stroke_id,
        pointer_id: seedPoint.pointer_id,
        device_id: 'd1',
        source: 'wintab',
        phase: 'move',
        x_px: 150,
        y_px: 190,
        pressure_0_1: 0.5,
        tilt_x_deg: 0,
        tilt_y_deg: 0,
        rotation_deg: 0,
        host_time_us: 300_000,
        device_time_us: 300_000,
        x: 150,
        y: 190,
        pressure: 0.5,
        tilt_x: 0,
        tilt_y: 0,
        rotation: 0,
        timestamp_ms: 300,
      },
    });

    const perfNowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      const { result } = renderHook(() =>
        usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
      );

      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: seedPoint.pointer_id,
              clientX: 150,
              clientY: 190,
              pressure: 0.6,
            })
          )
        );
        await Promise.resolve();
      });

      act(() => {
        params.isDrawingRef.current = true;
        params.strokeStateRef.current = 'active';
      });

      for (let i = 0; i < 12; i += 1) {
        act(() => {
          result.current.handlePointerMove(
            createReactPointerEvent(
              createNativePointerEvent({
                pointerId: seedPoint.pointer_id,
                clientX: 150 + i,
                clientY: 190,
                pressure: 0.7,
                buttons: 1,
              })
            )
          );
        });
      }
    } finally {
      perfNowSpy.mockRestore();
    }

    const rebaseCalls = ingressMocks.endUnifiedStroke.mock.calls.filter(
      (call) => call[0] === 'pointermove.native_empty.rebase'
    );
    expect(rebaseCalls).toHaveLength(1);
    const rebaseDiscardCalls = ingressMocks.discardNativeRoutedPoints.mock.calls.filter(
      (call) => call[0] === 'pointermove.native_empty.rebase_discard'
    );
    expect(rebaseDiscardCalls).toHaveLength(1);
  });

  it('routes window blur through focus isolation teardown stage', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    renderHook(() =>
      usePointerHandlers(params as unknown as Parameters<typeof usePointerHandlers>[0])
    );

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    expect(ingressMocks.endUnifiedStroke).toHaveBeenCalledWith(
      'focus_isolation.window_blur',
      undefined
    );
  });
});
