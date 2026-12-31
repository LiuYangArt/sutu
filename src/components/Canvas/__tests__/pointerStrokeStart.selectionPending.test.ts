import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '@/stores/selection';
import { useFileStore } from '@/stores/file';
import { useTabletStore } from '@/stores/tablet';
import { processPointerStrokeStart } from '../inputSession/pointerStrokeStart';
import { createStrokeAsyncControl } from '../inputSession/strokeAsyncControl';
import type { QueuedPoint } from '../inputSession/types';

function createPointerDownEvent(x = 120, y = 140): PointerEvent {
  return {
    pointerId: 7,
    pointerType: 'mouse',
    isTrusted: false,
    clientX: x,
    clientY: y,
    pressure: 0.8,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    shiftKey: false,
    timeStamp: 100,
  } as unknown as PointerEvent;
}

function createHarness(options?: {
  tool?: 'dodge' | 'burn';
  locked?: boolean;
  onInitializeStroke?: (replayed: QueuedPoint[], pendingEnd: boolean) => void;
}) {
  const isDrawingRef = { current: false };
  const strokeStateRef = { current: 'idle' };
  const pendingEndRef = { current: false };
  const finishingStrokePromiseRef = { current: null as Promise<void> | null };
  const strokeBootstrapPromiseRef = { current: null as Promise<void> | null };
  const pendingPoints: QueuedPoint[] = [];
  const emittedPoints: QueuedPoint[] = [];
  let finalizeCount = 0;

  const finalizeStroke = vi.fn(async () => {
    finalizeCount += 1;
    strokeStateRef.current = 'idle';
    isDrawingRef.current = false;
    pendingEndRef.current = false;
  });

  const finishCurrentStroke = vi.fn(async () => {
    if (!isDrawingRef.current) return;
    if (strokeStateRef.current === 'starting') {
      pendingEndRef.current = true;
      return;
    }
    if (strokeStateRef.current === 'active') {
      strokeStateRef.current = 'finishing';
      await finalizeStroke();
    }
  });

  const { requestFinishCurrentStroke, runStrokeBootstrap } = createStrokeAsyncControl({
    finishingStrokePromiseRef,
    strokeBootstrapPromiseRef,
    finishCurrentStroke,
  });

  const captureBeforeImage = vi.fn(async () => {});
  const initializeBrushStroke = vi.fn(async () => {
    if (strokeStateRef.current !== 'starting') return;
    strokeStateRef.current = 'active';
    const replayed = [...pendingPoints];
    emittedPoints.push(...replayed);
    pendingPoints.length = 0;
    options?.onInitializeStroke?.(replayed, pendingEndRef.current);
    if (pendingEndRef.current) {
      strokeStateRef.current = 'finishing';
      await finalizeStroke();
    }
  });

  const routePointerIngressPoints = vi.fn(
    (_stage: 'pointerdown.pointerevent_seed', points: Array<Record<string, unknown>>) => ({
      events: points.map((pt) => ({
        seq: 1,
        stroke_id: 7,
        pointer_id: 7,
        source: 'pointerevent',
        phase: 'down',
        x_px: Number(pt.x_px ?? 0),
        y_px: Number(pt.y_px ?? 0),
        pressure_0_1: Number(pt.pressure_0_1 ?? 0.8),
        tilt_x_deg: 0,
        tilt_y_deg: 0,
        rotation_deg: 0,
        host_time_us: 100000,
        device_time_us: 0,
        physical_x_px: Number(pt.x_px ?? 0),
        physical_y_px: Number(pt.y_px ?? 0),
      })),
    })
  );

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const rect = { left: 0, top: 0, width: 512, height: 512 } as DOMRect;

  const startStroke = (pe = createPointerDownEvent()) =>
    processPointerStrokeStart({
      pe,
      canvas,
      rect,
      pointerCanvasPoint: { x: pe.clientX, y: pe.clientY },
      currentTool: options?.tool ?? 'brush',
      layers: [{ id: 'layer-1', visible: true, locked: options?.locked }],
      activeLayerId: 'layer-1',
      tabletStateSnapshot: useTabletStore.getState(),
      lineMode: 'classic',
      classicGestureRef: { current: null },
      classicShiftPressedRef: { current: false },
      lastInputPosRef: { current: null },
      currentStrokeDownRef: { current: null },
      isDrawingRef,
      strokeStateRef,
      pendingEndRef,
      usingRawInput: { current: false },
      pointIndexRef: { current: 0 },
      latencyProfilerRef: { current: { markInputReceived: vi.fn() } },
      queuedPointSink: {
        replacePendingPoints: (pts) => {
          pendingPoints.length = 0;
          pendingPoints.push(...pts);
        },
        clearPendingPoints: () => {
          pendingPoints.length = 0;
        },
      },
      beginPointerSession: vi.fn(),
      consumeNativeRoutedPoints: vi.fn(() => ({
        events: [],
        cursor: { seq: 0 },
        bufferEpoch: 0,
        rawPoints: [],
      })),
      routePointerIngressPoints: routePointerIngressPoints as never,
      getIngressCursorSnapshot: () => ({ seq: 0 }),
      setDomSeededSession: vi.fn(),
      recordSessionDrop: vi.fn(),
      getDecisionLabels: () => ({}),
      clampUnitPressure: (v, fallback = 0.5) => (typeof v === 'number' ? v : fallback),
      resolveClassicLineEndPressure: (_p, _t, start) => start,
      resolveClassicGesturePoint: (_id, x, y) => ({ x, y }),
      getShiftLineAnchor: () => null,
      lockShiftLine: vi.fn(),
      constrainShiftLinePoint: (x, y) => ({ x, y }),
      logClassicShiftDiag: vi.fn(),
      finalizeQueuedPoint: (pt) => pt,
      runStrokeBootstrap,
      captureBeforeImage,
      initializeBrushStroke,
      normalizedPointerDownPhysicalX: (e) => e.clientX,
      normalizedPointerDownPhysicalY: (e) => e.clientY,
      resolvePointerEventHostTimeUsForSeed: (e) => Math.round(e.timeStamp * 1000),
      nativeSeedMaxTimeDeltaUs: 250000,
      nativeSeedMaxDistancePx: 120,
      eventToCanvasPoint: (_c, e) => ({ x: e.clientX, y: e.clientY }),
    });

  return {
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    pendingPoints,
    emittedPoints,
    captureBeforeImage,
    initializeBrushStroke,
    finalizeStroke,
    requestFinishCurrentStroke,
    routePointerIngressPoints,
    getFinalizeCount: () => finalizeCount,
    startStroke,
  };
}

describe('processPointerStrokeStart selectionMaskPending gate', () => {
  beforeEach(() => {
    useSelectionStore.getState().deselectAll();
    useFileStore.getState().setWebDraftStrokeActive(false);
  });

  afterEach(() => {
    useSelectionStore.getState().deselectAll();
    vi.restoreAllMocks();
  });

  it.each(['dodge', 'burn'] as const)(
    'routes %s once and respects a locked layer',
    async (tool) => {
      const allowed = createHarness({ tool });
      await allowed.startStroke(createPointerDownEvent());
      expect(allowed.emittedPoints).toHaveLength(1);
      const blocked = createHarness({ tool, locked: true });
      await blocked.startStroke(createPointerDownEvent());
      expect(blocked.initializeBrushStroke).not.toHaveBeenCalled();
    }
  );

  it('waits for pending selection mask without dropping buffered points or leaking before mask lands', async () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionMaskPending: true,
      selectionMaskBuildId: 42,
      bounds: { x: 100, y: 100, width: 100, height: 100 },
    });

    const maskReadyAtInit: boolean[] = [];
    const harness = createHarness({
      onInitializeStroke: () => {
        maskReadyAtInit.push(!useSelectionStore.getState().selectionMaskPending);
      },
    });

    const startPromise = harness.startStroke(createPointerDownEvent(120, 140));
    await Promise.resolve();
    await Promise.resolve();

    // Must still be waiting in 'starting' state (never bypass while selectionMaskPending === true)
    expect(harness.strokeStateRef.current).toBe('starting');
    expect(harness.initializeBrushStroke).not.toHaveBeenCalled();
    expect(harness.routePointerIngressPoints).toHaveBeenCalledWith(
      'pointerdown.pointerevent_seed',
      expect.any(Array)
    );

    // Simulate buffered move points arriving while waiting for the selection worker
    harness.pendingPoints.push({
      x: 135,
      y: 145,
      pressure: 0.75,
      tiltX: 0,
      tiltY: 0,
      rotation: 0,
      timestampMs: 110,
      source: 'pointerevent',
      phase: 'move',
      hostTimeUs: 110000,
      deviceTimeUs: 0,
      pointIndex: 1,
    });

    // Selection mask finishes building
    useSelectionStore.setState({
      selectionMask: new ImageData(512, 512),
      selectionMaskPending: false,
    });

    await startPromise;

    expect(maskReadyAtInit).toEqual([true]);
    expect(harness.strokeStateRef.current).toBe('active');
    expect(harness.emittedPoints).toHaveLength(2);
    expect(harness.emittedPoints[0]).toMatchObject({ x: 120, y: 140 });
    expect(harness.emittedPoints[1]).toMatchObject({ x: 135, y: 145 });
  });

  it('completes a quick tap when pointerup arrives before selectionMaskPending resolves (pendingEndRef=true)', async () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionMaskPending: true,
      selectionMaskBuildId: 77,
      bounds: { x: 100, y: 100, width: 100, height: 100 },
    });

    const harness = createHarness();
    const startPromise = harness.startStroke(createPointerDownEvent(125, 130));
    await Promise.resolve();

    // User immediately lifts pen before selection mask finishes building
    const finishPromise = harness.requestFinishCurrentStroke();
    expect(harness.pendingEndRef.current).toBe(true);
    expect(harness.initializeBrushStroke).not.toHaveBeenCalled();

    // Mask lands -> buffered tap replays and finalizeStroke cleanly closes the stroke
    useSelectionStore.setState({
      selectionMask: new ImageData(512, 512),
      selectionMaskPending: false,
    });

    await Promise.all([startPromise, finishPromise]);

    expect(harness.emittedPoints).toHaveLength(1);
    expect(harness.emittedPoints[0]).toMatchObject({ x: 125, y: 130 });
    expect(harness.getFinalizeCount()).toBe(1);
    expect(harness.strokeStateRef.current).toBe('idle');
    expect(harness.isDrawingRef.current).toBe(false);
    expect(harness.pendingEndRef.current).toBe(false);
  });

  it('unblocks cleanly when selection is cancelled while stroke bootstrap is waiting', async () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionMaskPending: true,
      selectionMaskBuildId: 91,
      bounds: { x: 100, y: 100, width: 100, height: 100 },
    });

    const harness = createHarness();
    const startPromise = harness.startStroke(createPointerDownEvent(125, 130));
    await Promise.resolve();
    expect(harness.initializeBrushStroke).not.toHaveBeenCalled();

    useSelectionStore.getState().deselectAll();
    await startPromise;

    expect(harness.initializeBrushStroke).toHaveBeenCalledTimes(1);
    expect(harness.emittedPoints).toHaveLength(1);
  });
});
