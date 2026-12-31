import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { RefObject } from 'react';
import type { ToolType } from '@/stores/tool';
import type { TabletInputPoint } from '@/stores/tablet';

const readPointBufferSinceMock = vi.fn();
const getTabletStateMock = vi.fn();
const clearPointBufferMock = vi.fn();
const subscribeHandlers: Array<(state: ReturnType<typeof getTabletStateMock>) => void> = [];
let movedHandler: (() => void) | null = null;

vi.mock('@/stores/tablet', () => ({
  readPointBufferSince: (...args: unknown[]) => readPointBufferSinceMock(...args),
  clearPointBuffer: () => clearPointBufferMock(),
  useTabletStore: {
    getState: () => getTabletStateMock(),
    subscribe: (listener: (state: ReturnType<typeof getTabletStateMock>) => void) => {
      subscribeHandlers.push(listener);
      return () => {
        const index = subscribeHandlers.indexOf(listener);
        if (index >= 0) {
          subscribeHandlers.splice(index, 1);
        }
      };
    },
  },
}));

let electronWindow = false;
vi.mock('@/platform/runtime', async (importOriginal) => {
  const runtime = await importOriginal<typeof import('@/platform/runtime')>();
  return {
    ...runtime,
    getRuntimeCapabilities: () =>
      runtime.getRuntimeCapabilities(electronWindow ? 'electron' : 'tauri'),
    desktopInput: () =>
      electronWindow
        ? {
            onMoved: (handler: () => void) => {
              movedHandler = handler;
              return () => {
                movedHandler = null;
              };
            },
          }
        : undefined,
  };
});

vi.mock('@/platform/adapter', async () => {
  const actual = await vi.importActual<typeof import('@/platform/adapter')>('@/platform/adapter');
  return {
    ...actual,
    isTauriRuntime: () => true,
    getCurrentWindow: () =>
      ({
        hide: vi.fn(async () => undefined),
        show: vi.fn(async () => undefined),
        destroy: vi.fn(async () => undefined),
        onCloseRequested: vi.fn(async () => () => undefined),
        onMoved: vi.fn(async (handler: () => void) => {
          movedHandler = handler;
          return () => {
            movedHandler = null;
          };
        }),
      }) as ReturnType<typeof actual.getCurrentWindow>,
  };
});

import { usePointerHandlers } from '../usePointerHandlers';

interface HookContext {
  container: HTMLDivElement;
  canvas: HTMLCanvasElement;
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
}

function createNativePoint(partial: Partial<TabletInputPoint>): TabletInputPoint {
  return {
    seq: partial.seq ?? 1,
    stroke_id: partial.stroke_id ?? 1,
    pointer_id: partial.pointer_id ?? 1,
    device_id: partial.device_id ?? 'tablet',
    source: partial.source ?? 'wintab',
    phase: partial.phase ?? 'move',
    x_px: partial.x_px ?? 0,
    y_px: partial.y_px ?? 0,
    pressure_0_1: partial.pressure_0_1 ?? 0.5,
    tilt_x_deg: partial.tilt_x_deg ?? 0,
    tilt_y_deg: partial.tilt_y_deg ?? 0,
    rotation_deg: partial.rotation_deg ?? 0,
    host_time_us: partial.host_time_us ?? 1000,
    device_time_us: partial.device_time_us ?? 1000,
    x: partial.x ?? partial.x_px ?? 0,
    y: partial.y ?? partial.y_px ?? 0,
    pressure: partial.pressure ?? partial.pressure_0_1 ?? 0.5,
    tilt_x: partial.tilt_x ?? partial.tilt_x_deg ?? 0,
    tilt_y: partial.tilt_y ?? partial.tilt_y_deg ?? 0,
    rotation: partial.rotation ?? partial.rotation_deg ?? 0,
    timestamp_ms: partial.timestamp_ms ?? 1,
  };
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
    type: init.type ?? 'pointermove',
    timeStamp: init.timeStamp ?? 1,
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
    sampleGpuPixelColor: undefined,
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
    getShiftLineAnchor: vi.fn(() => null),
    lineMode: 'ruler' as const,
    usingRawInput: { current: false },
    isDrawingRef: { current: false },
    strokeStateRef: { current: 'idle' },
    pendingPointsRef: { current: [] as Array<Record<string, unknown>> },
    inputQueueRef: { current: [] as Array<Record<string, unknown>> },
    pointIndexRef: { current: 0 },
    pendingEndRef: { current: false },
    lastInputPosRef: { current: null },
    latencyProfilerRef: { current: { markInputReceived: vi.fn() } },
    onBeforeCanvasMutation: vi.fn(),
  };
}

describe('usePointerHandlers native geometry path', () => {
  beforeEach(() => {
    electronWindow = false;
    readPointBufferSinceMock.mockReset();
    getTabletStateMock.mockReset();
    clearPointBufferMock.mockReset();
    subscribeHandlers.length = 0;
    movedHandler = null;
    delete (window as typeof window & { __forceNativePumpFallback?: boolean })
      .__forceNativePumpFallback;
    getTabletStateMock.mockReturnValue({
      isStreaming: true,
      backend: 'wintab',
      activeBackend: 'wintab',
      currentPoint: null,
    });
  });

  it('uses native x_px/y_px geometry in wintab mode', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [
          createNativePoint({ seq: 1, phase: 'down', x_px: 100, y_px: 120, pressure_0_1: 0.2 }),
        ],
        nextSeq: 1,
      })
      .mockReturnValueOnce({
        points: [
          createNativePoint({ seq: 2, phase: 'move', x_px: 240, y_px: 260, pressure_0_1: 0.35 }),
        ],
        nextSeq: 2,
      });

    act(() => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 1, clientX: 10, clientY: 10 })
        )
      );
    });

    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 1, clientX: 400, clientY: 420 })
        )
      );
    });

    const tail = params.pendingPointsRef.current[params.pendingPointsRef.current.length - 1] as
      | { x: number; y: number; pressure: number; source: string }
      | undefined;
    expect(tail).toBeDefined();
    expect(tail?.x).toBeCloseTo(240, 6);
    expect(tail?.y).toBeCloseTo(260, 6);
    expect(tail?.pressure).toBeCloseTo(0.35, 6);
    expect(tail?.source).toBe('wintab');
  });

  it('consumes native seed by stroke_id even when native pointer_id differs from DOM pointer', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [
        createNativePoint({
          seq: 1,
          stroke_id: 88,
          pointer_id: 99,
          phase: 'down',
          x_px: 150,
          y_px: 170,
          pressure_0_1: 0.3,
        }),
      ],
      nextSeq: 1,
      bufferEpoch: 0,
    });

    act(() => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 40,
            clientY: 60,
            type: 'pointerdown',
          })
        )
      );
    });

    const seed = params.pendingPointsRef.current[0] as
      | { x: number; y: number; pressure: number }
      | undefined;
    expect(seed).toBeDefined();
    expect(seed?.x).toBeCloseTo(150, 6);
    expect(seed?.y).toBeCloseTo(170, 6);
    expect(seed?.pressure).toBeCloseTo(0.3, 6);
  });

  it('queues explicit native up sample and does not use pointerup geometry patch', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [
          createNativePoint({ seq: 1, phase: 'down', x_px: 60, y_px: 70, pressure_0_1: 0.3 }),
        ],
        nextSeq: 1,
      })
      .mockReturnValueOnce({
        points: [createNativePoint({ seq: 2, phase: 'up', x_px: 300, y_px: 320, pressure_0_1: 0 })],
        nextSeq: 2,
      });

    act(() => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 1, clientX: 10, clientY: 10 })
        )
      );
    });

    params.strokeStateRef.current = 'active';
    params.isDrawingRef.current = true;
    params.inputQueueRef.current = [];

    act(() => {
      result.current.handlePointerUp(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 900,
            clientY: 920,
            type: 'pointerup',
            pressure: 0,
          })
        )
      );
    });

    const queue = params.inputQueueRef.current as Array<{ phase: string; x: number; y: number }>;
    expect(queue.length).toBeGreaterThan(0);
    const tail = queue[queue.length - 1];
    expect(tail?.phase).toBe('up');
    expect(tail?.x).toBeCloseTo(300, 6);
    expect(tail?.y).toBeCloseTo(320, 6);
  });

  it('uses pointer geometry in pointerevent mode', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    getTabletStateMock.mockReturnValue({
      isStreaming: true,
      backend: 'pointerevent',
      activeBackend: 'pointerevent',
      currentPoint: null,
    });
    readPointBufferSinceMock.mockReturnValue({ points: [], nextSeq: 0 });

    act(() => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 1, clientX: 100, clientY: 120 })
        )
      );
    });

    params.strokeStateRef.current = 'active';
    params.isDrawingRef.current = true;
    params.inputQueueRef.current = [];

    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({ pointerId: 1, clientX: 220, clientY: 260 })
        )
      );
    });

    const queue = params.inputQueueRef.current as Array<{ x: number; y: number; source: string }>;
    expect(queue).toHaveLength(1);
    expect(queue[0]?.x).toBeCloseTo(220, 6);
    expect(queue[0]?.y).toBeCloseTo(260, 6);
    expect(queue[0]?.source).toBe('pointerevent');
  });

  it('ignores stale native up-only seed on pointerdown', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [createNativePoint({ seq: 27, stroke_id: 1, phase: 'up', x_px: 480, y_px: 484 })],
      nextSeq: 27,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 120,
            clientY: 140,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.pendingPointsRef.current).toHaveLength(0);
    expect(params.lockShiftLine).toHaveBeenCalledWith({ x: 120, y: 140 });
  });

  it('resets native ingress on blur even when no active pointer exists', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    renderHook(() => usePointerHandlers(params as any));

    let seedSeq = 0;
    readPointBufferSinceMock.mockImplementation(() => {
      seedSeq += 1;
      return {
        points: [
          createNativePoint({
            seq: seedSeq,
            stroke_id: seedSeq,
            pointer_id: 1,
            phase: 'down',
            x_px: 100 + seedSeq * 4,
            y_px: 120 + seedSeq * 4,
            pressure_0_1: 0.02,
          }),
        ],
        nextSeq: seedSeq,
        bufferEpoch: 0,
      };
    });
    readPointBufferSinceMock.mockClear();

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    expect(readPointBufferSinceMock.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects stale native seed after blur isolation before next trusted pointerdown', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    const staleSeed = createNativePoint({
      seq: 90,
      stroke_id: 12,
      pointer_id: 12,
      phase: 'down',
      x_px: 480,
      y_px: 484,
      host_time_us: 1_730_000_000_000_000,
    });

    readPointBufferSinceMock.mockReturnValue({
      points: [staleSeed],
      nextSeq: 90,
      bufferEpoch: 0,
    });
    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [staleSeed],
        nextSeq: 90,
        bufferEpoch: 0,
      })
      .mockReturnValueOnce({
        points: [staleSeed],
        nextSeq: 90,
        bufferEpoch: 0,
      });

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 40,
            clientY: 50,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(readPointBufferSinceMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(params.pendingPointsRef.current).toHaveLength(0);
    expect(params.lockShiftLine).toHaveBeenCalledWith({ x: 40, y: 50 });
  });

  it.each(['tauri', 'electron'])(
    'drops near-by stale native seed after window move isolation on %s',
    async (host) => {
      electronWindow = host === 'electron';
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      const { result } = renderHook(() => usePointerHandlers(params as any));

      const staleSeed = createNativePoint({
        seq: 91,
        stroke_id: 13,
        pointer_id: 13,
        phase: 'down',
        x_px: 120,
        y_px: 20,
        host_time_us: 1_730_000_000_000_000,
      });

      readPointBufferSinceMock.mockReturnValue({
        points: [staleSeed],
        nextSeq: 91,
        bufferEpoch: 0,
      });

      act(() => {
        movedHandler?.();
      });

      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 120,
              clientY: 150,
              type: 'pointerdown',
              timeStamp: 1_730_000_000_050,
            })
          )
        );
        await Promise.resolve();
      });

      expect(clearPointBufferMock).toHaveBeenCalledTimes(2);
      expect(params.pendingPointsRef.current).toHaveLength(0);
      expect(params.lockShiftLine).toHaveBeenCalledWith({ x: 120, y: 150 });
    }
  );

  it('does not read native buffer on pointermove when there is no new native sample', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    const seedPoint = createNativePoint({
      seq: 10,
      stroke_id: 1,
      pointer_id: 1,
      phase: 'down',
      x_px: 180,
      y_px: 200,
      source: 'wintab',
    });

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [seedPoint],
      nextSeq: 10,
      bufferEpoch: 0,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    params.isDrawingRef.current = true;
    params.strokeStateRef.current = 'active';
    readPointBufferSinceMock.mockClear();
    getTabletStateMock.mockReturnValue({
      isStreaming: true,
      backend: 'wintab',
      activeBackend: 'wintab',
      currentPoint: {
        ...seedPoint,
        phase: 'move',
        pressure_0_1: 0.4,
        pressure: 0.4,
      },
    });

    act(() => {
      result.current.handlePointerMove(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 220,
            clientY: 260,
            type: 'pointermove',
            pressure: 0.5,
            buttons: 1,
          })
        )
      );
    });

    expect(readPointBufferSinceMock).not.toHaveBeenCalled();
  });

  it('drains native pump packets without starting a stroke during Space pan', () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    params.spacePressedRef.current = true;
    params.isPanning = true;

    getTabletStateMock.mockReturnValue({
      isStreaming: true,
      backend: 'macnative',
      activeBackend: 'macnative',
      currentPoint: null,
    });
    readPointBufferSinceMock.mockReturnValue({
      points: [],
      nextSeq: 0,
      bufferEpoch: 0,
    });

    let rafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback): number => {
        rafCallback = cb;
        return 1;
      });
    const cancelSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((): void => undefined);

    try {
      renderHook(() => usePointerHandlers(params as any));
      act(() => {
        rafCallback?.(0);
      });
      expect(readPointBufferSinceMock).toHaveBeenCalledWith(0);
      expect(params.captureBeforeImage).not.toHaveBeenCalled();
      expect(params.initializeBrushStroke).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('does not start native pump fallback by default when DOM is inactive', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    readPointBufferSinceMock.mockReturnValue({
      points: [createNativePoint({ seq: 1, stroke_id: 9, phase: 'down', x_px: 180, y_px: 200 })],
      nextSeq: 1,
      bufferEpoch: 0,
    });

    let rafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback): number => {
        rafCallback = cb;
        return 1;
      });
    const cancelSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((): void => undefined);
    const performanceNowSpy = vi.spyOn(performance, 'now').mockReturnValue(1_000);

    try {
      renderHook(() => usePointerHandlers(params as any));
      await act(async () => {
        rafCallback?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(readPointBufferSinceMock).not.toHaveBeenCalled();
      expect(params.captureBeforeImage).not.toHaveBeenCalled();
      expect(params.initializeBrushStroke).not.toHaveBeenCalled();
    } finally {
      performanceNowSpy.mockRestore();
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('consumes native pump packets when debug fallback flag is enabled', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    (
      window as typeof window & {
        __forceNativePumpFallback?: boolean;
      }
    ).__forceNativePumpFallback = true;

    readPointBufferSinceMock.mockReturnValue({
      points: [
        createNativePoint({ seq: 1, stroke_id: 9, phase: 'down', x_px: 180, y_px: 200 }),
        createNativePoint({ seq: 2, stroke_id: 9, phase: 'move', x_px: 210, y_px: 220 }),
        createNativePoint({
          seq: 3,
          stroke_id: 9,
          phase: 'up',
          x_px: 230,
          y_px: 240,
          pressure_0_1: 0,
          pressure: 0,
        }),
      ],
      nextSeq: 3,
      bufferEpoch: 0,
    });

    let rafCallback: FrameRequestCallback | null = null;
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback): number => {
        rafCallback = cb;
        return 1;
      });
    const cancelSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((): void => undefined);
    const performanceNowSpy = vi.spyOn(performance, 'now').mockReturnValue(1_000);

    try {
      renderHook(() => usePointerHandlers(params as any));
      await act(async () => {
        rafCallback?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(params.pendingPointsRef.current).toHaveLength(3);
      expect(
        params.pendingPointsRef.current.map((point) => (point as { phase?: string }).phase ?? null)
      ).toEqual(['down', 'move', 'up']);
      expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as typeof window & { __forceNativePumpFallback?: boolean })
        .__forceNativePumpFallback;
      performanceNowSpy.mockRestore();
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('adopts late trusted pointerdown after native-only session start instead of poisoning later DOM downs', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');

    readPointBufferSinceMock.mockReturnValue({
      points: [],
      nextSeq: 0,
      bufferEpoch: 0,
    });

    const { result } = renderHook(() => usePointerHandlers(params as any));
    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
            isTrusted: false,
          })
        )
      );
      await Promise.resolve();
    });

    params.isDrawingRef.current = true;
    params.strokeStateRef.current = 'active';
    readPointBufferSinceMock.mockClear();

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 101,
            clientY: 121,
            type: 'pointerdown',
            isTrusted: true,
          })
        )
      );
      await Promise.resolve();
    });

    expect((ctx.container as any).setPointerCapture).toHaveBeenCalledWith(1);
    expect(params.finishCurrentStroke).not.toHaveBeenCalled();
    expect(readPointBufferSinceMock).not.toHaveBeenCalled();
  });

  it('ignores late duplicate pointerdown when native stroke is already active', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [createNativePoint({ seq: 1, stroke_id: 1, phase: 'down', x_px: 180, y_px: 200 })],
        nextSeq: 1,
      })
      .mockReturnValue({
        points: [],
        nextSeq: 1,
      });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    params.isDrawingRef.current = true;
    params.strokeStateRef.current = 'active';
    vi.mocked(params.finishCurrentStroke).mockClear();
    readPointBufferSinceMock.mockClear();

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 101,
            clientY: 121,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.finishCurrentStroke).not.toHaveBeenCalled();
    expect(readPointBufferSinceMock).not.toHaveBeenCalled();
  });

  it('forces restart for stale duplicate pointerdown beyond ignore window', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [createNativePoint({ seq: 1, stroke_id: 1, phase: 'down', x_px: 180, y_px: 200 })],
        nextSeq: 1,
      })
      .mockReturnValue({
        points: [],
        nextSeq: 1,
      });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    params.isDrawingRef.current = true;
    params.strokeStateRef.current = 'active';
    vi.mocked(params.finishCurrentStroke).mockClear();
    readPointBufferSinceMock.mockClear();

    const restartNow = performance.now() + 1_000;
    const performanceNowSpy = vi.spyOn(performance, 'now').mockReturnValue(restartNow);
    try {
      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 101,
              clientY: 121,
              type: 'pointerdown',
            })
          )
        );
        await Promise.resolve();
      });
    } finally {
      performanceNowSpy.mockRestore();
    }

    expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
  });

  it('ignores stale duplicate pointerdown when session started without trusted down', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock.mockReturnValue({
      points: [],
      nextSeq: 0,
      bufferEpoch: 0,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
            isTrusted: false,
          })
        )
      );
      await Promise.resolve();
    });

    params.isDrawingRef.current = true;
    params.strokeStateRef.current = 'active';
    vi.mocked(params.finishCurrentStroke).mockClear();
    readPointBufferSinceMock.mockClear();

    const performanceNowSpy = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    try {
      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 101,
              clientY: 121,
              type: 'pointerdown',
              isTrusted: true,
            })
          )
        );
        await Promise.resolve();
      });
    } finally {
      performanceNowSpy.mockRestore();
    }

    expect(params.finishCurrentStroke).not.toHaveBeenCalled();
    expect(readPointBufferSinceMock).not.toHaveBeenCalled();
  });

  it('resets stale pointer session when backend switches before next pointerdown', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [createNativePoint({ seq: 1, stroke_id: 1, phase: 'down', x_px: 180, y_px: 200 })],
      nextSeq: 1,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    getTabletStateMock.mockReturnValue({
      isStreaming: true,
      backend: 'pointerevent',
      activeBackend: 'pointerevent',
      currentPoint: null,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 2,
            clientX: 130,
            clientY: 150,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect((ctx.container as any).releasePointerCapture).toHaveBeenCalledWith(1);
    expect((ctx.container as any).setPointerCapture).toHaveBeenCalledWith(2);
    expect(params.captureBeforeImage).toHaveBeenCalledTimes(2);
  });

  it('waits previous stroke finish before starting new stroke', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [
        createNativePoint({ seq: 1, phase: 'down', x_px: 180, y_px: 200, pressure_0_1: 0.4 }),
      ],
      nextSeq: 1,
    });

    let resolveFinish: (() => void) | null = null;
    vi.mocked(params.finishCurrentStroke).mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          resolveFinish = () => resolve(undefined);
        })
    );
    params.strokeStateRef.current = 'active';
    params.isDrawingRef.current = true;

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
    expect(params.captureBeforeImage).not.toHaveBeenCalled();

    await act(async () => {
      resolveFinish?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).toHaveBeenCalledTimes(1);
  });

  it('waits pending stroke bootstrap when previous stroke is still starting', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    getTabletStateMock.mockReturnValue({
      isStreaming: false,
      backend: 'pointerevent',
      activeBackend: 'pointerevent',
      currentPoint: null,
    });
    const { result } = renderHook(() => usePointerHandlers(params as any));

    let resolveFirstBootstrap: (() => void) | null = null;
    const firstBootstrap = new Promise<undefined>((resolve) => {
      resolveFirstBootstrap = () => resolve(undefined);
    });
    let bootstrapCallCount = 0;
    vi.mocked(params.captureBeforeImage).mockImplementation(() => {
      bootstrapCallCount += 1;
      return bootstrapCallCount === 1 ? firstBootstrap : Promise.resolve(undefined);
    });
    vi.mocked(params.finishCurrentStroke).mockResolvedValue(undefined);

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).toHaveBeenCalledTimes(1);
    expect(params.strokeStateRef.current).toBe('starting');
    expect(params.isDrawingRef.current).toBe(true);

    await act(async () => {
      result.current.handlePointerUp(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 100,
            clientY: 120,
            type: 'pointerup',
            buttons: 0,
            pressure: 0,
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 140,
            clientY: 160,
            type: 'pointerdown',
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstBootstrap?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).toHaveBeenCalledTimes(2);
  });

  it('bootstraps stroke from native_tick after pointerdown seed is empty', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    const nativeDown = createNativePoint({
      seq: 2,
      stroke_id: 10,
      pointer_id: 1,
      phase: 'down',
      x_px: 180,
      y_px: 200,
      pressure_0_1: 0.02,
    });

    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [],
        nextSeq: 0,
        bufferEpoch: 0,
      })
      .mockReturnValueOnce({
        points: [nativeDown],
        nextSeq: 2,
        bufferEpoch: 0,
      });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 180,
            clientY: 200,
            type: 'pointerdown',
            pressure: 0.01,
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).not.toHaveBeenCalled();
    expect(params.isDrawingRef.current).toBe(false);
    expect(params.strokeStateRef.current).toBe('idle');

    const nextState = {
      isStreaming: true,
      backend: 'wintab',
      activeBackend: 'wintab',
      currentPoint: nativeDown,
      nativeIngressTick: 1,
    };

    await act(async () => {
      subscribeHandlers.forEach((listener) =>
        listener(nextState as ReturnType<typeof getTabletStateMock>)
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(params.captureBeforeImage).toHaveBeenCalledTimes(1);
    expect(params.initializeBrushStroke).toHaveBeenCalledTimes(1);
    expect(params.isDrawingRef.current).toBe(true);
    expect(params.pendingPointsRef.current.length).toBeGreaterThan(0);
  });

  it('accepts low-pressure dom seed point into queue when native seed is bound', async () => {
    const ctx = createHookContext();
    const params = createHookParams(ctx, 'brush');
    const { result } = renderHook(() => usePointerHandlers(params as any));

    const nativeSeed = createNativePoint({
      seq: 4,
      stroke_id: 20,
      pointer_id: 1,
      phase: 'down',
      x_px: 120,
      y_px: 140,
      pressure_0_1: 0.03,
    });

    readPointBufferSinceMock.mockReturnValueOnce({
      points: [nativeSeed],
      nextSeq: 4,
      bufferEpoch: 0,
    });

    await act(async () => {
      result.current.handlePointerDown(
        createReactPointerEvent(
          createNativePointerEvent({
            pointerId: 1,
            clientX: 120,
            clientY: 140,
            type: 'pointerdown',
            pressure: 0.02,
          })
        )
      );
      await Promise.resolve();
    });

    expect(params.pendingPointsRef.current.length).toBeGreaterThan(0);
    const firstPoint = params.pendingPointsRef.current[0] as
      | {
          pressure?: number;
          sessionOwner?: string;
          ingressPath?: string;
          seedState?: string;
        }
      | undefined;
    expect(firstPoint?.pressure ?? 0).toBeGreaterThan(0);
    expect(firstPoint?.sessionOwner).toBe('dom_seeded');
    expect(firstPoint?.ingressPath).toBe('pointerdown_seed');
    expect(firstPoint?.seedState).toBe('seed_bound');
  });

  it('holds dom pointerup tail grace when recent native_tick movement is the only continuation evidence', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      getTabletStateMock.mockReturnValue({
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: null,
        nativeIngressTick: 0,
        inProximity: true,
      });

      const { result } = renderHook(() => usePointerHandlers(params as any));
      const nativeDown = createNativePoint({
        seq: 10,
        stroke_id: 31,
        pointer_id: 1,
        phase: 'down',
        x_px: 240,
        y_px: 260,
        pressure_0_1: 0.05,
        pressure: 0.05,
        host_time_us: 10_000,
        device_time_us: 10_000,
      });
      const nativeMove = createNativePoint({
        seq: 11,
        stroke_id: 31,
        pointer_id: 1,
        phase: 'move',
        x_px: 244,
        y_px: 264,
        pressure_0_1: 0.03,
        pressure: 0.03,
        host_time_us: 10_800,
        device_time_us: 10_800,
      });

      readPointBufferSinceMock
        .mockReturnValueOnce({
          points: [],
          nextSeq: 0,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [nativeDown],
          nextSeq: 10,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [nativeMove],
          nextSeq: 11,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [],
          nextSeq: 11,
          bufferEpoch: 0,
        });

      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 240,
              clientY: 260,
              type: 'pointerdown',
              pressure: 0.05,
            })
          )
        );
        await Promise.resolve();
      });

      const downState = {
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: nativeDown,
        nativeIngressTick: 1,
        inProximity: true,
      };
      getTabletStateMock.mockReturnValue(downState);
      await act(async () => {
        subscribeHandlers.forEach((listener) =>
          listener(downState as ReturnType<typeof getTabletStateMock>)
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const moveState = {
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: nativeMove,
        nativeIngressTick: 2,
        inProximity: true,
      };
      getTabletStateMock.mockReturnValue(moveState);
      await act(async () => {
        subscribeHandlers.forEach((listener) =>
          listener(moveState as ReturnType<typeof getTabletStateMock>)
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      params.strokeStateRef.current = 'active';
      params.isDrawingRef.current = true;
      vi.mocked(params.finishCurrentStroke).mockClear();

      act(() => {
        result.current.handlePointerUp(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 244,
              clientY: 264,
              type: 'pointerup',
              pressure: 0,
              buttons: 0,
            })
          )
        );
      });

      expect(params.finishCurrentStroke).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(16);
      });

      expect(params.finishCurrentStroke).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels dom pointerup tail grace when native continuation arrives inside the hold window', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      getTabletStateMock.mockReturnValue({
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: null,
        nativeIngressTick: 0,
        inProximity: true,
      });

      const { result } = renderHook(() => usePointerHandlers(params as any));
      const nativeDown = createNativePoint({
        seq: 1,
        stroke_id: 41,
        pointer_id: 1,
        phase: 'down',
        x_px: 180,
        y_px: 200,
        pressure_0_1: 0.05,
        pressure: 0.05,
      });
      const nativeMove = createNativePoint({
        seq: 2,
        stroke_id: 41,
        pointer_id: 1,
        phase: 'move',
        x_px: 182,
        y_px: 202,
        pressure_0_1: 0.03,
        pressure: 0.03,
      });
      const nativeContinuation = createNativePoint({
        seq: 3,
        stroke_id: 41,
        pointer_id: 1,
        phase: 'move',
        x_px: 186,
        y_px: 206,
        pressure_0_1: 0.02,
        pressure: 0.02,
      });

      readPointBufferSinceMock
        .mockReturnValueOnce({
          points: [nativeDown],
          nextSeq: 1,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [nativeMove],
          nextSeq: 2,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [],
          nextSeq: 2,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [nativeContinuation],
          nextSeq: 3,
          bufferEpoch: 0,
        });

      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 180,
              clientY: 200,
              type: 'pointerdown',
              pressure: 0.05,
            })
          )
        );
        await Promise.resolve();
      });

      params.strokeStateRef.current = 'active';
      params.isDrawingRef.current = true;
      params.inputQueueRef.current = [];
      vi.mocked(params.finishCurrentStroke).mockClear();

      act(() => {
        result.current.handlePointerMove(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 182,
              clientY: 202,
              type: 'pointermove',
              pressure: 0.03,
              buttons: 1,
            })
          )
        );
      });
      vi.mocked(params.finishCurrentStroke).mockClear();

      act(() => {
        result.current.handlePointerUp(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 182,
              clientY: 202,
              type: 'pointerup',
              pressure: 0,
              buttons: 0,
            })
          )
        );
      });

      expect(params.finishCurrentStroke).not.toHaveBeenCalled();

      const continuationState = {
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: nativeContinuation,
        nativeIngressTick: 1,
        inProximity: true,
      };
      getTabletStateMock.mockReturnValue(continuationState);
      await act(async () => {
        subscribeHandlers.forEach((listener) =>
          listener(continuationState as ReturnType<typeof getTabletStateMock>)
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(48);
      });

      expect(params.finishCurrentStroke).not.toHaveBeenCalled();
      expect(params.inputQueueRef.current.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes the stroke when dom pointerup tail grace expires without continuation', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createHookContext();
      const params = createHookParams(ctx, 'brush');
      getTabletStateMock.mockReturnValue({
        isStreaming: true,
        backend: 'wintab',
        activeBackend: 'wintab',
        currentPoint: null,
        nativeIngressTick: 0,
        inProximity: true,
      });

      const { result } = renderHook(() => usePointerHandlers(params as any));
      const nativeDown = createNativePoint({
        seq: 1,
        stroke_id: 52,
        pointer_id: 1,
        phase: 'down',
        x_px: 220,
        y_px: 240,
        pressure_0_1: 0.05,
        pressure: 0.05,
      });
      const nativeMove = createNativePoint({
        seq: 2,
        stroke_id: 52,
        pointer_id: 1,
        phase: 'move',
        x_px: 223,
        y_px: 243,
        pressure_0_1: 0.02,
        pressure: 0.02,
      });

      readPointBufferSinceMock
        .mockReturnValueOnce({
          points: [nativeDown],
          nextSeq: 1,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [nativeMove],
          nextSeq: 2,
          bufferEpoch: 0,
        })
        .mockReturnValueOnce({
          points: [],
          nextSeq: 2,
          bufferEpoch: 0,
        });

      await act(async () => {
        result.current.handlePointerDown(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 220,
              clientY: 240,
              type: 'pointerdown',
              pressure: 0.05,
            })
          )
        );
        await Promise.resolve();
      });

      params.strokeStateRef.current = 'active';
      params.isDrawingRef.current = true;
      vi.mocked(params.finishCurrentStroke).mockClear();

      act(() => {
        result.current.handlePointerMove(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 223,
              clientY: 243,
              type: 'pointermove',
              pressure: 0.02,
              buttons: 1,
            })
          )
        );
      });
      vi.mocked(params.finishCurrentStroke).mockClear();

      act(() => {
        result.current.handlePointerUp(
          createReactPointerEvent(
            createNativePointerEvent({
              pointerId: 1,
              clientX: 223,
              clientY: 243,
              type: 'pointerup',
              pressure: 0,
              buttons: 0,
            })
          )
        );
      });

      expect(params.finishCurrentStroke).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(48);
      });

      expect(params.finishCurrentStroke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
