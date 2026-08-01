import type { MutableRefObject, RefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode, ToolType } from '@/stores/tool';
import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { isNativeTabletStreamingState, parseNativeTabletSample } from '../inputUtils';
import { consumeNativeTickBatch } from './nativeIngressHandlers';
import type { ClassicGestureState } from './classicShiftSession';
import type { PendingNativeTailGraceState } from './nativeTailController';
import type { QueuedPoint } from './types';

type NativePointRecord = Parameters<typeof parseNativeTabletSample>[0] & {
  pointer_id: number;
  stroke_id: number;
  seq: number;
};

interface NativeTickSubscriptionParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  pendingNativeTailGraceRef: MutableRefObject<PendingNativeTailGraceState>;
  activePointerIdRef: MutableRefObject<number | null>;
  focusIsolationRef: MutableRefObject<boolean>;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  usingRawInput: MutableRefObject<boolean>;
  currentTool: ToolType;
  lineMode: BrushLineMode;
  getIngressGateState: () => {
    isCanvasInputLocked: boolean;
    spacePressed: boolean;
    isPanning: boolean;
    isZooming: boolean;
    currentTool: string;
  };
  consumeNativeRoutedPoints: (stage: 'native_tick') => { events: NativePointRecord[] };
  discardBufferedNativePoints: (reason: string) => void;
  bootstrapNativeStrokeFromIngress: (
    nativePoint: NativePointRecord,
    normalized: ReturnType<typeof parseNativeTabletSample>,
    mapped: { x: number; y: number },
    options: {
      stage: 'native_pump' | 'native_tick';
      tabletStateSnapshot?: ReturnType<typeof useTabletStore.getState>;
      domInactiveMs?: number;
    }
  ) => boolean;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: {
    pushByStrokeState: (
      point: QueuedPoint,
      strokeState: string,
      options?: { includeFinishing?: boolean }
    ) => boolean;
    replacePendingPoints: (points: QueuedPoint[]) => void;
  };
  recordAcceptedNativeTailEvidence: (input: {
    source: 'wintab' | 'macnative' | 'pointerevent';
    phase: 'down' | 'move' | 'up' | 'hover';
    pressure: number;
    hostTimeUs: number;
    deviceTimeUs: number;
    physicalXPx?: number;
    physicalYPx?: number;
    mappedCanvasX: number;
    mappedCanvasY: number;
    pointerId: number;
    strokeId: number;
    fallbackXPx: number;
    fallbackYPx: number;
  }) => void;
  isClassicShiftConstraintActive: (pointerId: number) => boolean;
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  shouldSkipClassicGesturePoint: (pointerId: number) => boolean;
  cancelPendingNativeTailGrace: (reason: string) => boolean;
  maybeHoldNativeTailTeardown: (params: {
    trigger: 'proximity_leave' | 'dom_pointerup';
    stage: string;
    pointerId?: number;
  }) => boolean;
  resetNativeWaitRecoveryState: () => void;
  armStaleTailIsolation: (stage: string) => void;
  buildNativeTeardownTracePayload: (
    teardownReason: string,
    teardownTrigger: string
  ) => Record<string, unknown>;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
  recordNativePrimaryConsume: (stage: 'native_tick' | 'native_pump', count: number) => void;
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
  logClassicShiftDiag: (
    scope: string,
    payload: Record<string, unknown>,
    gesture?: ClassicGestureState | null
  ) => void;
}

function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser';
}

export function subscribeNativeTick(
  params: NativeTickSubscriptionParams
): (() => void) | undefined {
  const {
    canvasRef,
    pendingNativeTailGraceRef,
    activePointerIdRef,
    focusIsolationRef,
    isDrawingRef,
    strokeStateRef,
    pointIndexRef,
    latencyProfilerRef,
    lastInputPosRef,
    classicGestureRef,
    usingRawInput,
    currentTool,
    lineMode,
    getIngressGateState,
    consumeNativeRoutedPoints,
    discardBufferedNativePoints,
    bootstrapNativeStrokeFromIngress,
    finalizeQueuedPoint,
    queuedPointSink,
    recordAcceptedNativeTailEvidence,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    cancelPendingNativeTailGrace,
    maybeHoldNativeTailTeardown,
    resetNativeWaitRecoveryState,
    armStaleTailIsolation,
    buildNativeTeardownTracePayload,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    recordNativePrimaryConsume,
    eventToCanvasPoint,
    logClassicShiftDiag,
  } = params;

  const subscribeStore = (
    useTabletStore as unknown as {
      subscribe?: (
        listener: (state: ReturnType<typeof useTabletStore.getState>) => void
      ) => () => void;
    }
  ).subscribe;
  if (typeof subscribeStore !== 'function') {
    return undefined;
  }

  const initialState = useTabletStore.getState();
  let lastIngressTick = initialState.nativeIngressTick;
  let lastInProximity = initialState.inProximity;
  return subscribeStore((state) => {
    const proximityChanged = state.inProximity !== lastInProximity;
    const exitedProximity = lastInProximity === true && state.inProximity === false;
    const enteredProximity = lastInProximity === false && state.inProximity === true;
    lastInProximity = state.inProximity;
    if (enteredProximity) {
      cancelPendingNativeTailGrace('proximity_reenter');
    }
    if (exitedProximity) {
      armStaleTailIsolation('proximity_leave');
    }
    if (!proximityChanged && state.nativeIngressTick === lastIngressTick) {
      return;
    }
    if (
      state.nativeIngressTick !== lastIngressTick &&
      pendingNativeTailGraceRef.current.timeoutId !== null &&
      state.currentPoint &&
      (state.currentPoint.source === 'wintab' || state.currentPoint.source === 'macnative') &&
      state.currentPoint.phase !== 'up' &&
      state.currentPoint.pressure_0_1 > 0
    ) {
      cancelPendingNativeTailGrace('native_tick_state_continuation');
    }
    lastIngressTick = state.nativeIngressTick;

    if (!isStrokeTool(currentTool)) {
      return;
    }
    if (!isNativeTabletStreamingState(state)) {
      return;
    }
    if (focusIsolationRef.current) {
      discardBufferedNativePoints('native_tick.focus_isolation_discard');
      return;
    }

    const gateState = getIngressGateState();
    const blockedByGesture =
      gateState.isCanvasInputLocked ||
      gateState.spacePressed ||
      gateState.isPanning ||
      gateState.isZooming ||
      gateState.currentTool === 'move';
    if (blockedByGesture) {
      consumeNativeRoutedPoints('native_tick');
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const nativeBatch = consumeNativeRoutedPoints('native_tick');
    if (nativeBatch.events.length <= 0) {
      return;
    }
    const nativeTickConsumedCount = consumeNativeTickBatch({
      state,
      canvas,
      rect,
      nativeBatchEvents: nativeBatch.events,
      activePointerIdRef,
      isDrawingRef,
      bootstrapNativeStrokeFromIngress,
      lineMode,
      classicGestureRef,
      logClassicShiftDiag,
      latencyProfilerRef,
      pointIndexRef,
      strokeStateRef,
      lastInputPosRef,
      finalizeQueuedPoint,
      queuedPointSink,
      recordAcceptedNativeTailEvidence,
      isClassicShiftConstraintActive,
      resolveClassicGesturePoint,
      shouldSkipClassicGesturePoint,
      usingRawInput,
      cancelPendingNativeTailGrace,
      maybeHoldNativeTailTeardown,
      resetNativeWaitRecoveryState,
      armStaleTailIsolation,
      buildNativeTeardownTracePayload,
      teardownUnifiedIngressStroke,
      endPointerSession,
      requestFinishCurrentStroke,
      eventToCanvasPoint,
    });
    recordNativePrimaryConsume('native_tick', nativeTickConsumedCount);
  });
}
