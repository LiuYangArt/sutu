import type { MutableRefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import { logTabletTrace } from '@/utils/tabletTrace';
import {
  isNativeTabletStreamingState,
  mapNativeWindowPxToCanvasPoint,
  parseNativeTabletSample,
  parsePointerEventSample,
} from '../inputUtils';
import type { InputSessionDropReasonLabel, QueuedPoint } from './types';

interface ProcessPointerStrokeMoveParams {
  nativeEvent: PointerEvent;
  activePointerId: number | null;
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  mappedHoverPoint: { x: number; y: number };
  coalescedEvents: PointerEvent[];
  isDrawingRef: MutableRefObject<boolean>;
  usingRawInput: MutableRefObject<boolean>;
  nativeMissingInputStreakRef: MutableRefObject<number>;
  nativeWaitInputStreakRef: MutableRefObject<number>;
  strokeStateRef: MutableRefObject<string>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<{
    markInputReceived: (idx: number, evt: PointerEvent) => void;
  }>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  activePointerIdRef: MutableRefObject<number | null>;
  routePointerIngressPoints: (
    stage: 'pointermove.pointerevent',
    points: Array<Record<string, unknown>>
  ) => { events: Array<Parameters<typeof parseNativeTabletSample>[0]> };
  consumeNativeRoutedPoints: (stage: 'pointermove') => {
    events: Array<
      Parameters<typeof parseNativeTabletSample>[0] & {
        pointer_id: number;
        stroke_id: number;
        seq: number;
      }
    >;
    cursor: { seq: number };
    bufferEpoch: number;
    rawPoints: unknown[];
  };
  getIngressCursorSnapshot: () => { seq: number };
  isClassicShiftConstraintActive: (pointerId: number) => boolean;
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  shouldSkipClassicGesturePoint: (pointerId: number) => boolean;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: {
    pushByStrokeState: (
      point: QueuedPoint,
      strokeState: string,
      options?: { includeFinishing?: boolean }
    ) => boolean;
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
  getDecisionLabels: (dropReason?: InputSessionDropReasonLabel) => Record<string, unknown>;
  recordSessionDrop: (
    dropReason: InputSessionDropReasonLabel,
    payload: { pressure01: number; pointerId: number }
  ) => void;
  recoverFromNativeWaitStall: (params: {
    reason: 'native_empty';
    nativeEvent: PointerEvent;
    mappedCanvas: { x: number; y: number };
    readCursorSeq: number;
    latestNativeSeq: number | null;
    waitStreak: number;
    missingStreak: number;
  }) => boolean;
  resetNativeWaitRecoveryState: () => void;
  clampUnitPressure: (value: unknown, fallback?: number) => number;
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
}

interface ProcessRawPointerIngressParams {
  events: PointerEvent[];
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  activePointerIdRef: MutableRefObject<number | null>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<{
    markInputReceived: (idx: number, evt: PointerEvent) => void;
  }>;
  strokeStateRef: MutableRefObject<string>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  routePointerIngressPoints: (
    stage: 'pointerrawupdate.pointerevent',
    points: Array<Record<string, unknown>>
  ) => { events: Array<Parameters<typeof parseNativeTabletSample>[0]> };
  isClassicShiftConstraintActive: (pointerId: number) => boolean;
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  shouldSkipClassicGesturePoint: (pointerId: number) => boolean;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: {
    pushByStrokeState: (
      point: QueuedPoint,
      strokeState: string,
      options?: { includeFinishing?: boolean }
    ) => boolean;
  };
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
}

export function processPointerStrokeMove(params: ProcessPointerStrokeMoveParams): void {
  const {
    nativeEvent,
    activePointerId,
    canvas,
    rect,
    mappedHoverPoint,
    coalescedEvents,
    isDrawingRef,
    usingRawInput,
    nativeMissingInputStreakRef,
    nativeWaitInputStreakRef,
    strokeStateRef,
    pointIndexRef,
    latencyProfilerRef,
    lastInputPosRef,
    activePointerIdRef,
    routePointerIngressPoints,
    consumeNativeRoutedPoints,
    getIngressCursorSnapshot,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    finalizeQueuedPoint,
    queuedPointSink,
    recordAcceptedNativeTailEvidence,
    getDecisionLabels,
    recordSessionDrop,
    recoverFromNativeWaitStall,
    resetNativeWaitRecoveryState,
    clampUnitPressure,
    eventToCanvasPoint,
  } = params;

  if (!isDrawingRef.current || usingRawInput.current) {
    return;
  }

  const tabletState = useTabletStore.getState();
  const isNativeBackendActive = isNativeTabletStreamingState(tabletState);
  const shouldUseNativeBackend = isNativeBackendActive && nativeEvent.isTrusted;
  if (shouldUseNativeBackend) {
    const hasPointerContact =
      (typeof nativeEvent.pressure === 'number' && nativeEvent.pressure > 0) ||
      nativeEvent.buttons !== 0;
    const latestNativePoint = tabletState.currentPoint;
    const latestNativeSeq =
      latestNativePoint &&
      (latestNativePoint.source === 'wintab' || latestNativePoint.source === 'macnative')
        ? latestNativePoint.seq
        : null;
    const readCursorSeq = getIngressCursorSnapshot().seq;
    const nativeCursorAheadOfBuffer =
      typeof latestNativeSeq === 'number' &&
      Number.isFinite(latestNativeSeq) &&
      latestNativeSeq < readCursorSeq;
    const hasNewNativeSample =
      typeof latestNativeSeq !== 'number' || !Number.isFinite(latestNativeSeq)
        ? true
        : latestNativeSeq > readCursorSeq;
    if (!hasNewNativeSample && !nativeCursorAheadOfBuffer) {
      nativeMissingInputStreakRef.current = 0;
      nativeWaitInputStreakRef.current = hasPointerContact
        ? nativeWaitInputStreakRef.current + 1
        : 0;
      if (hasPointerContact) {
        logTabletTrace('frontend.pointermove.native_wait', {
          pointer_id: nativeEvent.pointerId,
          active_pointer_id: activePointerId,
          read_cursor_seq: readCursorSeq,
          latest_native_seq: latestNativeSeq,
          wait_streak: nativeWaitInputStreakRef.current,
          pointer_contact: hasPointerContact,
          mapped_canvas_x: mappedHoverPoint.x,
          mapped_canvas_y: mappedHoverPoint.y,
          pressure: nativeEvent.pressure,
          buttons: nativeEvent.buttons,
        });
      }
      return;
    }
    if (nativeCursorAheadOfBuffer) {
      logTabletTrace('frontend.pointermove.native_cursor_rewind_rebase', {
        pointer_id: nativeEvent.pointerId,
        active_pointer_id: activePointerId,
        read_cursor_seq: readCursorSeq,
        latest_native_seq: latestNativeSeq,
        pointer_contact: hasPointerContact,
        mapped_canvas_x: mappedHoverPoint.x,
        mapped_canvas_y: mappedHoverPoint.y,
        pressure: nativeEvent.pressure,
        buttons: nativeEvent.buttons,
      });
    }
    const nativeBatch = consumeNativeRoutedPoints('pointermove');
    const resolvedNativePoints = nativeBatch.events;
    if (resolvedNativePoints.length === 0) {
      nativeWaitInputStreakRef.current = hasPointerContact
        ? nativeWaitInputStreakRef.current + 1
        : 0;
      nativeMissingInputStreakRef.current = hasPointerContact
        ? nativeMissingInputStreakRef.current + 1
        : 0;
      if (hasPointerContact) {
        recordSessionDrop('native_empty', {
          pressure01: clampUnitPressure(nativeEvent.pressure),
          pointerId: nativeEvent.pointerId,
        });
      }
      logTabletTrace('frontend.pointermove.native_empty', {
        pointer_id: nativeEvent.pointerId,
        active_pointer_id: activePointerId,
        read_cursor_seq: nativeBatch.cursor.seq,
        buffer_epoch: nativeBatch.bufferEpoch,
        buffered_native_points: nativeBatch.rawPoints.length,
        wait_streak: nativeWaitInputStreakRef.current,
        missing_streak: nativeMissingInputStreakRef.current,
        pointer_contact: hasPointerContact,
        mapped_canvas_x: mappedHoverPoint.x,
        mapped_canvas_y: mappedHoverPoint.y,
        pressure: nativeEvent.pressure,
        buttons: nativeEvent.buttons,
        ...getDecisionLabels('native_empty'),
      });
      if (nativeMissingInputStreakRef.current >= 3) {
        logTabletTrace('frontend.anomaly.native_missing_with_pointer', {
          pointer_id: nativeEvent.pointerId,
          active_pointer_id: activePointerId,
          missing_streak: nativeMissingInputStreakRef.current,
          mapped_canvas_x: mappedHoverPoint.x,
          mapped_canvas_y: mappedHoverPoint.y,
          pressure: nativeEvent.pressure,
          buttons: nativeEvent.buttons,
        });
      }
      if (
        hasPointerContact &&
        nativeWaitInputStreakRef.current >= 6 &&
        recoverFromNativeWaitStall({
          reason: 'native_empty',
          nativeEvent,
          mappedCanvas: mappedHoverPoint,
          readCursorSeq: nativeBatch.cursor.seq,
          latestNativeSeq,
          waitStreak: nativeWaitInputStreakRef.current,
          missingStreak: nativeMissingInputStreakRef.current,
        })
      ) {
        return;
      }
      return;
    }
    resetNativeWaitRecoveryState();

    let firstNativeConsumed: {
      seq: number;
      strokeId: number;
      phase: string;
      mappedX: number;
      mappedY: number;
    } | null = null;
    let lastNativeConsumed: {
      seq: number;
      strokeId: number;
      phase: string;
      mappedX: number;
      mappedY: number;
    } | null = null;
    for (const nativePoint of resolvedNativePoints) {
      const normalized = parseNativeTabletSample(nativePoint);
      if (normalized.phase === 'hover') continue;

      const mapped = mapNativeWindowPxToCanvasPoint(
        canvas,
        rect,
        normalized.xPx,
        normalized.yPx,
        normalized.source
      );
      const classicConstraintPointerId = activePointerIdRef.current ?? nativeEvent.pointerId;
      const constrainedMapped = isClassicShiftConstraintActive(classicConstraintPointerId)
        ? resolveClassicGesturePoint(classicConstraintPointerId, mapped.x, mapped.y)
        : mapped;
      if (shouldSkipClassicGesturePoint(classicConstraintPointerId)) {
        continue;
      }
      const idx = pointIndexRef.current++;
      latencyProfilerRef.current.markInputReceived(idx, nativeEvent);
      const queuedPoint = finalizeQueuedPoint({
        x: constrainedMapped.x,
        y: constrainedMapped.y,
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
        pointIndex: idx,
      });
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
      const decisionLabels = getDecisionLabels();

      logTabletTrace('frontend.pointermove.native_consume', {
        pointer_id: nativeEvent.pointerId,
        native_pointer_id: nativePoint.pointer_id,
        seq: nativePoint.seq,
        stroke_id: nativePoint.stroke_id,
        phase: normalized.phase,
        source: normalized.source,
        x_px: normalized.xPx,
        y_px: normalized.yPx,
        mapped_canvas_x: constrainedMapped.x,
        mapped_canvas_y: constrainedMapped.y,
        pressure_0_1: normalized.pressure,
        host_time_us: normalized.hostTimeUs,
        device_time_us: normalized.deviceTimeUs,
        session_owner: decisionLabels.session_owner,
        ingress_path: decisionLabels.ingress_path,
        seed_state: decisionLabels.seed_state,
      });
      const consumed = {
        seq: nativePoint.seq,
        strokeId: nativePoint.stroke_id,
        phase: normalized.phase,
        mappedX: constrainedMapped.x,
        mappedY: constrainedMapped.y,
      };
      if (!firstNativeConsumed) {
        firstNativeConsumed = consumed;
      }
      lastNativeConsumed = consumed;

      queuedPointSink.pushByStrokeState(queuedPoint, strokeStateRef.current);
    }
    if (firstNativeConsumed && lastNativeConsumed) {
      logTabletTrace('frontend.pointermove.compare', {
        pointer_id: nativeEvent.pointerId,
        pointer_canvas_x: mappedHoverPoint.x,
        pointer_canvas_y: mappedHoverPoint.y,
        native_first_seq: firstNativeConsumed.seq,
        native_first_stroke_id: firstNativeConsumed.strokeId,
        native_first_phase: firstNativeConsumed.phase,
        native_first_canvas_x: firstNativeConsumed.mappedX,
        native_first_canvas_y: firstNativeConsumed.mappedY,
        native_last_seq: lastNativeConsumed.seq,
        native_last_stroke_id: lastNativeConsumed.strokeId,
        native_last_phase: lastNativeConsumed.phase,
        native_last_canvas_x: lastNativeConsumed.mappedX,
        native_last_canvas_y: lastNativeConsumed.mappedY,
        delta_last_x: lastNativeConsumed.mappedX - mappedHoverPoint.x,
        delta_last_y: lastNativeConsumed.mappedY - mappedHoverPoint.y,
      });
    }
    return;
  }

  for (let eventIndex = 0; eventIndex < coalescedEvents.length; eventIndex += 1) {
    const evt = coalescedEvents[eventIndex]!;
    const normalized = parsePointerEventSample(evt);
    const ingressBatch = routePointerIngressPoints('pointermove.pointerevent', [
      {
        seq: 0,
        stroke_id: activePointerId ?? evt.pointerId,
        pointer_id: evt.pointerId,
        source: normalized.source,
        phase: normalized.phase,
        x_px: evt.clientX,
        y_px: evt.clientY,
        pressure_0_1: normalized.pressure,
        tilt_x_deg: normalized.tiltX * 90,
        tilt_y_deg: normalized.tiltY * 90,
        rotation_deg: normalized.rotation,
        host_time_us: normalized.hostTimeUs,
        device_time_us: normalized.deviceTimeUs,
        physical_x_px: normalized.physicalXPx,
        physical_y_px: normalized.physicalYPx,
      },
    ]);
    const routedEvent = ingressBatch.events[0];
    if (!routedEvent) {
      continue;
    }
    const routedSample = parseNativeTabletSample(routedEvent);
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(
      canvas,
      { clientX: routedSample.xPx, clientY: routedSample.yPx },
      rect
    );
    const classicConstraintPointerId = activePointerIdRef.current ?? evt.pointerId;
    const constrainedCanvas = isClassicShiftConstraintActive(classicConstraintPointerId)
      ? resolveClassicGesturePoint(classicConstraintPointerId, canvasX, canvasY)
      : { x: canvasX, y: canvasY };
    if (shouldSkipClassicGesturePoint(classicConstraintPointerId)) {
      continue;
    }
    const idx = pointIndexRef.current++;
    latencyProfilerRef.current.markInputReceived(idx, evt);
    const queuedPoint = finalizeQueuedPoint({
      x: constrainedCanvas.x,
      y: constrainedCanvas.y,
      pressure: routedSample.pressure,
      tiltX: routedSample.tiltX,
      tiltY: routedSample.tiltY,
      rotation: routedSample.rotation,
      timestampMs: routedSample.timestampMs,
      source: routedSample.source,
      phase: routedSample.phase,
      hostTimeUs: routedSample.hostTimeUs,
      deviceTimeUs: routedSample.deviceTimeUs,
      physicalXPx: routedSample.physicalXPx,
      physicalYPx: routedSample.physicalYPx,
      pointIndex: idx,
    });
    if (!queuedPoint) {
      continue;
    }
    lastInputPosRef.current = { x: queuedPoint.x, y: queuedPoint.y };
    const decisionLabels = getDecisionLabels();

    logTabletTrace('frontend.pointermove.pointerevent_consume', {
      pointer_id: evt.pointerId,
      phase: routedSample.phase,
      source: routedSample.source,
      client_x: routedSample.xPx,
      client_y: routedSample.yPx,
      mapped_canvas_x: constrainedCanvas.x,
      mapped_canvas_y: constrainedCanvas.y,
      pressure_0_1: routedSample.pressure,
      host_time_us: routedSample.hostTimeUs,
      device_time_us: routedSample.deviceTimeUs,
      session_owner: decisionLabels.session_owner,
      ingress_path: decisionLabels.ingress_path,
      seed_state: decisionLabels.seed_state,
    });

    queuedPointSink.pushByStrokeState(queuedPoint, strokeStateRef.current);
  }
}

export function processRawPointerIngress(params: ProcessRawPointerIngressParams): void {
  const {
    events,
    canvas,
    rect,
    activePointerIdRef,
    pointIndexRef,
    latencyProfilerRef,
    strokeStateRef,
    lastInputPosRef,
    routePointerIngressPoints,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    finalizeQueuedPoint,
    queuedPointSink,
    eventToCanvasPoint,
  } = params;

  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const evt = events[eventIndex]!;
    const normalized = parsePointerEventSample(evt);
    const ingressBatch = routePointerIngressPoints('pointerrawupdate.pointerevent', [
      {
        seq: 0,
        stroke_id: activePointerIdRef.current ?? evt.pointerId,
        pointer_id: evt.pointerId,
        source: normalized.source,
        phase: normalized.phase,
        x_px: evt.clientX,
        y_px: evt.clientY,
        pressure_0_1: normalized.pressure,
        tilt_x_deg: normalized.tiltX * 90,
        tilt_y_deg: normalized.tiltY * 90,
        rotation_deg: normalized.rotation,
        host_time_us: normalized.hostTimeUs,
        device_time_us: normalized.deviceTimeUs,
        physical_x_px: normalized.physicalXPx,
        physical_y_px: normalized.physicalYPx,
      },
    ]);
    const routedEvent = ingressBatch.events[0];
    if (!routedEvent) {
      continue;
    }
    const routedSample = parseNativeTabletSample(routedEvent);
    const mapped = eventToCanvasPoint(
      canvas,
      { clientX: routedSample.xPx, clientY: routedSample.yPx },
      rect
    );
    const classicConstraintPointerId = activePointerIdRef.current ?? evt.pointerId;
    const constrainedMapped = isClassicShiftConstraintActive(classicConstraintPointerId)
      ? resolveClassicGesturePoint(classicConstraintPointerId, mapped.x, mapped.y)
      : mapped;
    if (shouldSkipClassicGesturePoint(classicConstraintPointerId)) {
      continue;
    }
    const idx = pointIndexRef.current++;
    latencyProfilerRef.current.markInputReceived(idx, evt);
    const queuedPoint = finalizeQueuedPoint({
      x: constrainedMapped.x,
      y: constrainedMapped.y,
      pressure: routedSample.pressure,
      tiltX: routedSample.tiltX,
      tiltY: routedSample.tiltY,
      rotation: routedSample.rotation,
      timestampMs: routedSample.timestampMs,
      source: routedSample.source,
      phase: routedSample.phase,
      hostTimeUs: routedSample.hostTimeUs,
      deviceTimeUs: routedSample.deviceTimeUs,
      physicalXPx: routedSample.physicalXPx,
      physicalYPx: routedSample.physicalYPx,
      pointIndex: idx,
    });
    if (!queuedPoint) {
      continue;
    }
    lastInputPosRef.current = { x: queuedPoint.x, y: queuedPoint.y };

    queuedPointSink.pushByStrokeState(queuedPoint, strokeStateRef.current, {
      includeFinishing: true,
    });

    logTabletTrace('frontend.pointerrawupdate.pointerevent_consume', {
      pointer_id: evt.pointerId,
      phase: routedSample.phase,
      source: routedSample.source,
      client_x: routedSample.xPx,
      client_y: routedSample.yPx,
      mapped_canvas_x: constrainedMapped.x,
      mapped_canvas_y: constrainedMapped.y,
      pressure_0_1: routedSample.pressure,
      host_time_us: routedSample.hostTimeUs,
      device_time_us: routedSample.deviceTimeUs,
      session_owner: queuedPoint.sessionOwner ?? null,
      ingress_path: queuedPoint.ingressPath ?? null,
      seed_state: queuedPoint.seedState ?? null,
    });
  }
}
