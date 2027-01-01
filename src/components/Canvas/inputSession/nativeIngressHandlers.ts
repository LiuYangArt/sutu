import { documentTarget, sameDocument, inputBlocked } from '@/document/transactions';
import type { MutableRefObject } from 'react';
import { useFileStore } from '@/stores/file';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode } from '@/stores/tool';
import type { Layer } from '@/stores/document';
import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { logTabletTrace } from '@/utils/tabletTrace';
import { parseNativeTabletSample } from '../inputUtils';
import { teardownSessionWithFinish } from './nativeTeardown';
import type { ClassicGestureState } from './classicShiftSession';
import type { QueuedPoint } from './types';
import { waitForPendingSelectionMaskBeforeStroke } from './selectionMaskStrokeGate';

type NativePointRecord = Parameters<typeof parseNativeTabletSample>[0] & {
  pointer_id: number;
  stroke_id: number;
  seq: number;
};

type EventToCanvasPoint = (
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
) => { x: number; y: number };

interface QueuedPointSinkApi {
  pushByStrokeState: (
    point: QueuedPoint,
    strokeState: string,
    options?: { includeFinishing?: boolean }
  ) => boolean;
  replacePendingPoints: (points: QueuedPoint[]) => void;
}

interface NativeEvidenceRecorderInput {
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
}

interface NativeCommonQueueParams {
  pointIndexRef: MutableRefObject<number>;
  strokeStateRef: MutableRefObject<string>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: QueuedPointSinkApi;
  recordAcceptedNativeTailEvidence: (input: NativeEvidenceRecorderInput) => void;
}

interface NativeClassicConstraintParams {
  isClassicShiftConstraintActive: (pointerId: number) => boolean;
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  shouldSkipClassicGesturePoint: (pointerId: number) => boolean;
}

interface NativeBootstrapParams {
  nativePoint: NativePointRecord;
  normalized: ReturnType<typeof parseNativeTabletSample>;
  mapped: { x: number; y: number };
  options: {
    stage: 'native_pump' | 'native_tick';
    tabletStateSnapshot?: ReturnType<typeof useTabletStore.getState>;
    domInactiveMs?: number;
  };
  activeLayerId: string | null;
  layers: Layer[];
  lineMode: BrushLineMode;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  classicShiftPressedRef: MutableRefObject<boolean>;
  constrainShiftLinePoint: (x: number, y: number) => { x: number; y: number };
  getShiftLineAnchor: () => { x: number; y: number; pressure: number } | null;
  lockShiftLine: (point: { x: number; y: number }) => void;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  currentStrokeDownRef: MutableRefObject<{ x: number; y: number } | null>;
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
  usingRawInput: MutableRefObject<boolean>;
  onBeforeCanvasMutation?: () => void;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingEndRef: MutableRefObject<boolean>;
  hasPendingPoints: () => boolean;
  pointIndexRef: MutableRefObject<number>;
  queuedPointSink: QueuedPointSinkApi;
  runStrokeBootstrap: (task: () => Promise<void>) => Promise<void>;
  captureBeforeImage: () => Promise<void>;
  initializeBrushStroke: () => Promise<void>;
  resolveClassicLineEndPressure: (
    preferredEndPressure: number | undefined,
    tabletStateSnapshot: ReturnType<typeof useTabletStore.getState>,
    startPressure: number
  ) => number;
  clampUnitPressure: (value: unknown, fallback?: number) => number;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  getDecisionLabels: () => Record<string, unknown>;
  recordAcceptedNativeTailEvidence: (input: NativeEvidenceRecorderInput) => void;
  setNativeFallbackSession: (path: 'native_tick' | 'native_pump_debug') => void;
  logClassicShiftDiag: (
    scope: string,
    payload: Record<string, unknown>,
    gesture?: ClassicGestureState | null
  ) => void;
}

interface NativeTickBatchParams extends NativeCommonQueueParams, NativeClassicConstraintParams {
  state: ReturnType<typeof useTabletStore.getState>;
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  nativeBatchEvents: NativePointRecord[];
  activePointerIdRef: MutableRefObject<number | null>;
  isDrawingRef: MutableRefObject<boolean>;
  bootstrapNativeStrokeFromIngress: (
    nativePoint: NativePointRecord,
    normalized: ReturnType<typeof parseNativeTabletSample>,
    mapped: { x: number; y: number },
    options: NativeBootstrapParams['options']
  ) => boolean;
  lineMode: BrushLineMode;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  logClassicShiftDiag: (
    scope: string,
    payload: Record<string, unknown>,
    gesture?: ClassicGestureState | null
  ) => void;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  usingRawInput: MutableRefObject<boolean>;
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
  eventToCanvasPoint: EventToCanvasPoint;
}

interface NativePumpBatchParams extends NativeCommonQueueParams, NativeClassicConstraintParams {
  tabletState: ReturnType<typeof useTabletStore.getState>;
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  nativeBatchEvents: NativePointRecord[];
  domInactiveForMs: number;
  sessionStartedWithoutTrustedDownRef: MutableRefObject<boolean>;
  isDrawingRef: MutableRefObject<boolean>;
  bootstrapNativeStrokeFromIngress: (
    nativePoint: NativePointRecord,
    normalized: ReturnType<typeof parseNativeTabletSample>,
    mapped: { x: number; y: number },
    options: NativeBootstrapParams['options']
  ) => boolean;
  usingRawInput: MutableRefObject<boolean>;
  maybeHoldNativeTailTeardown: (params: {
    trigger: 'proximity_leave' | 'dom_pointerup';
    stage: string;
    pointerId?: number;
  }) => boolean;
  cancelPendingNativeTailGrace: (reason: string) => boolean;
  resetNativeWaitRecoveryState: () => void;
  armStaleTailIsolation: (stage: string) => void;
  buildNativeTeardownTracePayload: (
    teardownReason: string,
    teardownTrigger: string
  ) => Record<string, unknown>;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
  eventToCanvasPoint: EventToCanvasPoint;
}

function buildQueuedPointFromNormalized(params: {
  normalized: ReturnType<typeof parseNativeTabletSample>;
  mapped: { x: number; y: number };
  pointIndex: number;
}): QueuedPoint {
  const { normalized, mapped, pointIndex } = params;
  return {
    x: mapped.x,
    y: mapped.y,
    pressure: normalized.pressure,
    tiltX: normalized.tiltX,
    tiltY: normalized.tiltY,
    rotation: normalized.rotation,
    timestampMs: normalized.timestampMs,
    source: normalized.source,
    phase: normalized.phase,
    hostTimeUs: normalized.hostTimeUs,
    deviceTimeUs: normalized.deviceTimeUs,
    physicalXPx: normalized.physicalXPx,
    physicalYPx: normalized.physicalYPx,
    pointIndex,
  };
}

export function bootstrapNativeStrokeFromIngress(params: NativeBootstrapParams): boolean {
  if (inputBlocked('stroke-end')) return false;
  const strokeOrigin = documentTarget();
  const {
    nativePoint,
    normalized,
    mapped,
    options,
    activeLayerId,
    layers,
    lineMode,
    classicGestureRef,
    classicShiftPressedRef,
    constrainShiftLinePoint,
    getShiftLineAnchor,
    lockShiftLine,
    lastInputPosRef,
    currentStrokeDownRef,
    beginPointerSession,
    usingRawInput,
    onBeforeCanvasMutation,
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    hasPendingPoints,
    pointIndexRef,
    queuedPointSink,
    runStrokeBootstrap,
    captureBeforeImage,
    initializeBrushStroke,
    resolveClassicLineEndPressure,
    clampUnitPressure,
    finalizeQueuedPoint,
    getDecisionLabels,
    recordAcceptedNativeTailEvidence,
    setNativeFallbackSession,
    logClassicShiftDiag,
  } = params;

  if (isDrawingRef.current || normalized.phase !== 'down') {
    return false;
  }

  const activeLayer = layers.find((layer) => layer.id === activeLayerId);
  if (!activeLayerId || !activeLayer?.visible) {
    logTabletTrace(`frontend.${options.stage}.stroke_skip`, {
      reason: 'active_layer_unavailable',
      pointer_id: nativePoint.pointer_id,
      stroke_id: nativePoint.stroke_id,
      phase: normalized.phase,
    });
    return false;
  }

  setNativeFallbackSession(options.stage === 'native_tick' ? 'native_tick' : 'native_pump_debug');

  const shouldUseClassicGesture = lineMode === 'classic' && classicShiftPressedRef.current;
  const constrainedDown =
    lineMode === 'classic'
      ? { x: mapped.x, y: mapped.y }
      : constrainShiftLinePoint(mapped.x, mapped.y);
  if (!shouldUseClassicGesture) {
    logClassicShiftDiag(`${options.stage}.pointerdown.classic_disabled`, {
      pointer_id: nativePoint.pointer_id,
      line_mode: lineMode,
      shift_pressed_ref: classicShiftPressedRef.current,
      mapped_x: mapped.x,
      mapped_y: mapped.y,
    });
    classicGestureRef.current = null;
  } else {
    const anchorSample = getShiftLineAnchor();
    classicGestureRef.current = {
      pointerId: nativePoint.pointer_id,
      down: { x: constrainedDown.x, y: constrainedDown.y },
      anchor: anchorSample,
      deferClickCandidate: false,
      downPressure: normalized.pressure,
      moved: false,
      axis: null,
      constraintActive: true,
    };
    logClassicShiftDiag(
      `${options.stage}.pointerdown.classic_arm`,
      {
        pointer_id: nativePoint.pointer_id,
        line_mode: lineMode,
        shift_pressed_ref: classicShiftPressedRef.current,
        mapped_x: mapped.x,
        mapped_y: mapped.y,
        anchor_exists: anchorSample !== null,
      },
      classicGestureRef.current
    );
  }

  if (lineMode !== 'classic') {
    lockShiftLine({ x: constrainedDown.x, y: constrainedDown.y });
  }

  lastInputPosRef.current = { x: constrainedDown.x, y: constrainedDown.y };
  currentStrokeDownRef.current = { x: constrainedDown.x, y: constrainedDown.y };

  beginPointerSession(nativePoint.pointer_id, false);
  usingRawInput.current = false;
  onBeforeCanvasMutation?.();

  isDrawingRef.current = true;
  useFileStore.getState().setWebDraftStrokeActive(true);
  strokeStateRef.current = 'starting';
  pendingEndRef.current = false;

  const shouldBuildClassicInitialSegment =
    shouldUseClassicGesture && classicGestureRef.current?.anchor !== null;
  if (shouldBuildClassicInitialSegment) {
    const anchorPoint = classicGestureRef.current!.anchor!;
    const startTimestampMs = Math.max(0, normalized.timestampMs - 1);
    const startHostTimeUs = Math.max(0, Math.round(startTimestampMs * 1000));
    const startPressure = clampUnitPressure(anchorPoint.pressure, normalized.pressure);
    const endPressure = resolveClassicLineEndPressure(
      normalized.pressure,
      options.tabletStateSnapshot ?? useTabletStore.getState(),
      startPressure
    );
    queuedPointSink.replacePendingPoints(
      [
        {
          x: anchorPoint.x,
          y: anchorPoint.y,
          pressure: startPressure,
          tiltX: normalized.tiltX,
          tiltY: normalized.tiltY,
          rotation: normalized.rotation,
          timestampMs: startTimestampMs,
          source: normalized.source,
          phase: 'down' as const,
          hostTimeUs: startHostTimeUs,
          deviceTimeUs: normalized.deviceTimeUs,
          physicalXPx: normalized.physicalXPx,
          physicalYPx: normalized.physicalYPx,
          pointIndex: pointIndexRef.current++,
        },
        {
          x: constrainedDown.x,
          y: constrainedDown.y,
          pressure: endPressure,
          tiltX: normalized.tiltX,
          tiltY: normalized.tiltY,
          rotation: normalized.rotation,
          timestampMs: normalized.timestampMs,
          source: normalized.source,
          phase: 'move' as const,
          hostTimeUs: normalized.hostTimeUs,
          deviceTimeUs: normalized.deviceTimeUs,
          physicalXPx: normalized.physicalXPx,
          physicalYPx: normalized.physicalYPx,
          pointIndex: pointIndexRef.current++,
        },
      ]
        .map(finalizeQueuedPoint)
        .filter((point): point is QueuedPoint => point !== null)
    );
    logClassicShiftDiag(
      `${options.stage}.pointerdown.classic_initial_segment_built`,
      {
        pointer_id: nativePoint.pointer_id,
        segment_start_x: anchorPoint.x,
        segment_start_y: anchorPoint.y,
        segment_end_x: constrainedDown.x,
        segment_end_y: constrainedDown.y,
      },
      classicGestureRef.current
    );
  } else {
    const idx = pointIndexRef.current++;
    queuedPointSink.replacePendingPoints(
      [buildQueuedPointFromNormalized({ normalized, mapped: constrainedDown, pointIndex: idx })]
        .map(finalizeQueuedPoint)
        .filter((point): point is QueuedPoint => point !== null)
    );
  }

  if (hasPendingPoints()) {
    recordAcceptedNativeTailEvidence({
      source: normalized.source,
      phase: normalized.phase,
      pressure: normalized.pressure,
      hostTimeUs: normalized.hostTimeUs,
      deviceTimeUs: normalized.deviceTimeUs,
      physicalXPx: normalized.physicalXPx,
      physicalYPx: normalized.physicalYPx,
      mappedCanvasX: constrainedDown.x,
      mappedCanvasY: constrainedDown.y,
      pointerId: nativePoint.pointer_id,
      strokeId: nativePoint.stroke_id,
      fallbackXPx: normalized.xPx,
      fallbackYPx: normalized.yPx,
    });
  }

  window.__strokeDiagnostics?.onStrokeStart();
  logTabletTrace(`frontend.${options.stage}.stroke_start`, {
    pointer_id: nativePoint.pointer_id,
    stroke_id: nativePoint.stroke_id,
    seq: nativePoint.seq,
    phase: normalized.phase,
    mapped_canvas_x: constrainedDown.x,
    mapped_canvas_y: constrainedDown.y,
    pressure_0_1: normalized.pressure,
    dom_inactive_ms: options.domInactiveMs ?? null,
    ...getDecisionLabels(),
  });

  void runStrokeBootstrap(async () => {
    await waitForPendingSelectionMaskBeforeStroke();
    if (strokeStateRef.current !== 'starting' || !isDrawingRef.current) {
      return;
    }
    if (!sameDocument(strokeOrigin) || inputBlocked('stroke-end')) return;
    await captureBeforeImage();
    if (!sameDocument(strokeOrigin) || inputBlocked('stroke-end')) return;
    await initializeBrushStroke();
  });
  return true;
}

export function consumeNativeTickBatch(params: NativeTickBatchParams): number {
  const {
    state,
    canvas,
    rect,
    nativeBatchEvents,
    activePointerIdRef,
    isDrawingRef,
    bootstrapNativeStrokeFromIngress: bootstrapNative,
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
  } = params;

  let nativeTickConsumedCount = 0;
  for (const nativePoint of nativeBatchEvents) {
    const normalized = parseNativeTabletSample(nativePoint);
    if (normalized.phase === 'hover') continue;
    nativeTickConsumedCount += 1;

    const mapped = eventToCanvasPoint(
      canvas,
      { clientX: normalized.xPx, clientY: normalized.yPx },
      rect
    );
    if (!isDrawingRef.current) {
      const started = bootstrapNative(nativePoint, normalized, mapped, {
        stage: 'native_tick',
        tabletStateSnapshot: state,
      });
      if (!started) {
        continue;
      }
      continue;
    }

    const classicConstraintPointerId = activePointerIdRef.current ?? nativePoint.pointer_id;
    const constrainedMapped = isClassicShiftConstraintActive(classicConstraintPointerId)
      ? resolveClassicGesturePoint(classicConstraintPointerId, mapped.x, mapped.y)
      : mapped;
    const shouldSkipQueuedPoint =
      normalized.phase !== 'up' && shouldSkipClassicGesturePoint(classicConstraintPointerId);
    if (shouldSkipQueuedPoint) {
      continue;
    }

    const idx = pointIndexRef.current++;
    latencyProfilerRef.current.markInputReceived(idx, {
      timeStamp: normalized.timestampMs,
    } as PointerEvent);
    const queuedPoint = finalizeQueuedPoint(
      buildQueuedPointFromNormalized({
        normalized,
        mapped: constrainedMapped,
        pointIndex: idx,
      })
    );
    if (!queuedPoint) {
      continue;
    }

    recordAcceptedNativeTailEvidence({
      source: normalized.source,
      phase: normalized.phase,
      pressure: normalized.pressure,
      hostTimeUs: normalized.hostTimeUs,
      deviceTimeUs: normalized.deviceTimeUs,
      physicalXPx: normalized.physicalXPx,
      physicalYPx: normalized.physicalYPx,
      mappedCanvasX: constrainedMapped.x,
      mappedCanvasY: constrainedMapped.y,
      pointerId: nativePoint.pointer_id,
      strokeId: nativePoint.stroke_id,
      fallbackXPx: normalized.xPx,
      fallbackYPx: normalized.yPx,
    });
    lastInputPosRef.current = { x: queuedPoint.x, y: queuedPoint.y };

    queuedPointSink.pushByStrokeState(queuedPoint, strokeStateRef.current, {
      includeFinishing: true,
    });

    logTabletTrace('frontend.ingress.native_tick_consume', {
      pointer_id: nativePoint.pointer_id,
      stroke_id: nativePoint.stroke_id,
      seq: nativePoint.seq,
      phase: normalized.phase,
      mapped_canvas_x: constrainedMapped.x,
      mapped_canvas_y: constrainedMapped.y,
      pressure_0_1: normalized.pressure,
      session_owner: queuedPoint.sessionOwner ?? null,
      ingress_path: queuedPoint.ingressPath ?? null,
      seed_state: queuedPoint.seedState ?? null,
    });

    if (normalized.phase === 'up') {
      const isProximityLeaveTeardown = state.inProximity === false;
      const teardownStage = isProximityLeaveTeardown
        ? 'native_tick.proximity_leave.pointerup'
        : 'native_tick.pointerup';
      logClassicShiftDiag(
        'native_tick.pointerup',
        {
          pointer_id: nativePoint.pointer_id,
          mapped_canvas_x: constrainedMapped.x,
          mapped_canvas_y: constrainedMapped.y,
          stroke_state: strokeStateRef.current,
          proximity_leave_teardown: isProximityLeaveTeardown,
        },
        lineMode === 'classic' ? classicGestureRef.current : null
      );
      if (
        isProximityLeaveTeardown &&
        maybeHoldNativeTailTeardown({
          trigger: 'proximity_leave',
          stage: teardownStage,
          pointerId: nativePoint.pointer_id,
        })
      ) {
        continue;
      }
      cancelPendingNativeTailGrace('native_tick_pointerup');
      usingRawInput.current = false;
      resetNativeWaitRecoveryState();
      if (isProximityLeaveTeardown) {
        armStaleTailIsolation('native_tick.proximity_leave.pointerup');
      }
      teardownSessionWithFinish({
        stage: teardownStage,
        pointerId: nativePoint.pointer_id,
        teardownPayload: buildNativeTeardownTracePayload(
          isProximityLeaveTeardown ? 'native_tick_proximity_leave' : 'native_tick_pointerup',
          'native_tick'
        ),
        teardownUnifiedIngressStroke,
        endPointerSession,
        requestFinishCurrentStroke,
      });
    }
  }

  return nativeTickConsumedCount;
}

export function consumeNativePumpBatch(params: NativePumpBatchParams): void {
  const {
    tabletState,
    canvas,
    rect,
    nativeBatchEvents,
    domInactiveForMs,
    sessionStartedWithoutTrustedDownRef,
    isDrawingRef,
    bootstrapNativeStrokeFromIngress: bootstrapNative,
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
    maybeHoldNativeTailTeardown,
    cancelPendingNativeTailGrace,
    resetNativeWaitRecoveryState,
    armStaleTailIsolation,
    buildNativeTeardownTracePayload,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    eventToCanvasPoint,
  } = params;

  for (const nativePoint of nativeBatchEvents) {
    const normalized = parseNativeTabletSample(nativePoint);
    if (normalized.phase === 'hover') continue;

    const mapped = eventToCanvasPoint(
      canvas,
      { clientX: normalized.xPx, clientY: normalized.yPx },
      rect
    );

    if (!isDrawingRef.current) {
      bootstrapNative(nativePoint, normalized, mapped, {
        stage: 'native_pump',
        tabletStateSnapshot: tabletState,
        domInactiveMs: domInactiveForMs,
      });
      continue;
    }

    const fallbackMode = sessionStartedWithoutTrustedDownRef.current
      ? 'pump_only_session'
      : 'debug_forced';

    const idx = pointIndexRef.current++;
    const constrainedMapped = isClassicShiftConstraintActive(nativePoint.pointer_id)
      ? resolveClassicGesturePoint(nativePoint.pointer_id, mapped.x, mapped.y)
      : mapped;
    if (shouldSkipClassicGesturePoint(nativePoint.pointer_id)) {
      continue;
    }
    const queuedPoint = finalizeQueuedPoint(
      buildQueuedPointFromNormalized({
        normalized,
        mapped: constrainedMapped,
        pointIndex: idx,
      })
    );
    if (!queuedPoint) {
      continue;
    }
    recordAcceptedNativeTailEvidence({
      source: normalized.source,
      phase: normalized.phase,
      pressure: normalized.pressure,
      hostTimeUs: normalized.hostTimeUs,
      deviceTimeUs: normalized.deviceTimeUs,
      physicalXPx: normalized.physicalXPx,
      physicalYPx: normalized.physicalYPx,
      mappedCanvasX: constrainedMapped.x,
      mappedCanvasY: constrainedMapped.y,
      pointerId: nativePoint.pointer_id,
      strokeId: nativePoint.stroke_id,
      fallbackXPx: normalized.xPx,
      fallbackYPx: normalized.yPx,
    });
    lastInputPosRef.current = { x: queuedPoint.x, y: queuedPoint.y };

    queuedPointSink.pushByStrokeState(queuedPoint, strokeStateRef.current, {
      includeFinishing: true,
    });

    logTabletTrace('frontend.native_pump.consume', {
      pointer_id: nativePoint.pointer_id,
      stroke_id: nativePoint.stroke_id,
      seq: nativePoint.seq,
      phase: normalized.phase,
      mapped_canvas_x: constrainedMapped.x,
      mapped_canvas_y: constrainedMapped.y,
      pressure_0_1: normalized.pressure,
      stroke_state: strokeStateRef.current,
      fallback_mode: fallbackMode,
      session_owner: queuedPoint.sessionOwner ?? null,
      ingress_path: queuedPoint.ingressPath ?? null,
      seed_state: queuedPoint.seedState ?? null,
    });

    if (normalized.phase === 'up') {
      const isProximityLeaveTeardown = tabletState.inProximity === false;
      const teardownStage = isProximityLeaveTeardown
        ? 'native_pump.proximity_leave.pointerup'
        : 'native_pump.pointerup';
      if (
        isProximityLeaveTeardown &&
        maybeHoldNativeTailTeardown({
          trigger: 'proximity_leave',
          stage: teardownStage,
          pointerId: nativePoint.pointer_id,
        })
      ) {
        continue;
      }
      cancelPendingNativeTailGrace('native_pump_pointerup');
      usingRawInput.current = false;
      resetNativeWaitRecoveryState();
      if (isProximityLeaveTeardown) {
        armStaleTailIsolation('native_pump.proximity_leave.pointerup');
      }
      teardownSessionWithFinish({
        stage: teardownStage,
        pointerId: nativePoint.pointer_id,
        teardownPayload: buildNativeTeardownTracePayload(
          isProximityLeaveTeardown ? 'native_pump_proximity_leave' : 'native_pump_pointerup',
          'native_pump'
        ),
        teardownUnifiedIngressStroke,
        endPointerSession,
        requestFinishCurrentStroke,
      });
    }
  }
}
