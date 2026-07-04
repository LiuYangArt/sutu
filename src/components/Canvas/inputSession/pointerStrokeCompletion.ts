import type { MutableRefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode } from '@/stores/tool';
import { logTabletTrace } from '@/utils/tabletTrace';
import {
  isNativeTabletStreamingState,
  parseNativeTabletSample,
  parsePointerEventSample,
} from '../inputUtils';
import type { ClassicGestureState } from './classicShiftSession';
import type { QueuedPoint } from './types';

type CompletionPrefix = 'pointerup' | 'pointercancel' | 'lostpointercapture';

type RoutedNativePoint = Parameters<typeof parseNativeTabletSample>[0] & {
  pointer_id: number;
  stroke_id: number;
  seq: number;
};

interface PointerStrokeCompletionParams {
  nativeEvent: PointerEvent;
  completionPrefix: CompletionPrefix;
  canvas: HTMLCanvasElement;
  lineMode: BrushLineMode;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<{
    markInputReceived: (idx: number, evt: PointerEvent) => void;
  }>;
  strokeStateRef: MutableRefObject<string>;
  consumeNativeRoutedPoints: (stage: 'pointerup') => { events: RoutedNativePoint[] };
  routePointerIngressPoints: (
    stage:
      | 'pointerup.pointerevent'
      | 'pointercancel.pointerevent'
      | 'lostpointercapture.pointerevent',
    points: Array<Record<string, unknown>>
  ) => { events: Array<Parameters<typeof parseNativeTabletSample>[0]> };
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: {
    pushManyByStrokeState: (
      points: QueuedPoint[],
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
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  hasClassicGestureExceededAxisLockThreshold: (
    gesture: ClassicGestureState,
    canvasX: number,
    canvasY: number
  ) => boolean;
  logClassicShiftDiag: (
    scope: string,
    payload: Record<string, unknown>,
    gesture?: ClassicGestureState | null
  ) => void;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  maybeHoldNativeTailTeardown: (params: {
    trigger: 'dom_pointerup';
    stage: 'pointerup.dom_tail_grace';
    pointerId: number;
  }) => boolean;
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
}

function collectNativePointerUpTailPoints(
  params: Pick<
    PointerStrokeCompletionParams,
    | 'nativeEvent'
    | 'canvas'
    | 'pointIndexRef'
    | 'latencyProfilerRef'
    | 'consumeNativeRoutedPoints'
    | 'finalizeQueuedPoint'
    | 'recordAcceptedNativeTailEvidence'
    | 'eventToCanvasPoint'
  >
): { queuedTailPoints: QueuedPoint[]; nativeBatchHasExplicitUp: boolean } {
  const {
    nativeEvent,
    canvas,
    pointIndexRef,
    latencyProfilerRef,
    consumeNativeRoutedPoints,
    finalizeQueuedPoint,
    recordAcceptedNativeTailEvidence,
    eventToCanvasPoint,
  } = params;

  const rect = canvas.getBoundingClientRect();
  const nativeBatch = consumeNativeRoutedPoints('pointerup');
  const queuedTailPoints: QueuedPoint[] = [];
  let nativeBatchHasExplicitUp = false;

  for (const nativePoint of nativeBatch.events) {
    const normalized = parseNativeTabletSample(nativePoint);
    if (normalized.phase === 'hover') continue;
    if (normalized.phase === 'up') {
      nativeBatchHasExplicitUp = true;
    }
    const mapped = eventToCanvasPoint(
      canvas,
      { clientX: normalized.xPx, clientY: normalized.yPx },
      rect
    );
    const idx = pointIndexRef.current++;
    latencyProfilerRef.current.markInputReceived(idx, nativeEvent);
    const queuedPoint = finalizeQueuedPoint({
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
      mappedCanvasX: mapped.x,
      mappedCanvasY: mapped.y,
      pointerId: nativePoint.pointer_id,
      strokeId: nativePoint.stroke_id,
      fallbackXPx: normalized.xPx,
      fallbackYPx: normalized.yPx,
    });
    queuedTailPoints.push(queuedPoint);
    logTabletTrace('frontend.pointerup.native_consume', {
      pointer_id: nativeEvent.pointerId,
      native_pointer_id: nativePoint.pointer_id,
      seq: nativePoint.seq,
      stroke_id: nativePoint.stroke_id,
      phase: normalized.phase,
      source: normalized.source,
      x_px: normalized.xPx,
      y_px: normalized.yPx,
      mapped_canvas_x: mapped.x,
      mapped_canvas_y: mapped.y,
      pressure_0_1: normalized.pressure,
      host_time_us: normalized.hostTimeUs,
      device_time_us: normalized.deviceTimeUs,
      session_owner: queuedPoint.sessionOwner ?? null,
      ingress_path: queuedPoint.ingressPath ?? null,
      seed_state: queuedPoint.seedState ?? null,
    });
  }

  return { queuedTailPoints, nativeBatchHasExplicitUp };
}

function collectPointerEventUpTailPoints(
  params: Pick<
    PointerStrokeCompletionParams,
    | 'nativeEvent'
    | 'completionPrefix'
    | 'canvas'
    | 'pointIndexRef'
    | 'latencyProfilerRef'
    | 'routePointerIngressPoints'
    | 'finalizeQueuedPoint'
    | 'eventToCanvasPoint'
  >
): QueuedPoint[] {
  const {
    nativeEvent,
    completionPrefix,
    canvas,
    pointIndexRef,
    latencyProfilerRef,
    routePointerIngressPoints,
    finalizeQueuedPoint,
    eventToCanvasPoint,
  } = params;

  const rect = canvas.getBoundingClientRect();
  const pointerUpCanvas = eventToCanvasPoint(canvas, nativeEvent, rect);
  const normalized = parsePointerEventSample(nativeEvent);
  const ingressBatch = routePointerIngressPoints(`${completionPrefix}.pointerevent`, [
    {
      seq: 0,
      stroke_id: nativeEvent.pointerId,
      pointer_id: nativeEvent.pointerId,
      source: normalized.source,
      phase: 'up',
      x_px: nativeEvent.clientX,
      y_px: nativeEvent.clientY,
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
    const idx = pointIndexRef.current++;
    latencyProfilerRef.current.markInputReceived(idx, nativeEvent);
    const queuedPoint = finalizeQueuedPoint({
      x: pointerUpCanvas.x,
      y: pointerUpCanvas.y,
      pressure: normalized.pressure,
      tiltX: normalized.tiltX,
      tiltY: normalized.tiltY,
      rotation: normalized.rotation,
      timestampMs: normalized.timestampMs,
      source: normalized.source,
      phase: 'up',
      hostTimeUs: normalized.hostTimeUs,
      deviceTimeUs: normalized.deviceTimeUs,
      physicalXPx: normalized.physicalXPx,
      physicalYPx: normalized.physicalYPx,
      pointIndex: idx,
    });
    logTabletTrace('frontend.pointerup.pointerevent_fallback', {
      pointer_id: nativeEvent.pointerId,
      phase: 'up',
      source: normalized.source,
      client_x: nativeEvent.clientX,
      client_y: nativeEvent.clientY,
      mapped_canvas_x: pointerUpCanvas.x,
      mapped_canvas_y: pointerUpCanvas.y,
      pressure_0_1: normalized.pressure,
      host_time_us: normalized.hostTimeUs,
      device_time_us: normalized.deviceTimeUs,
      session_owner: queuedPoint?.sessionOwner ?? null,
      ingress_path: queuedPoint?.ingressPath ?? null,
      seed_state: queuedPoint?.seedState ?? null,
    });
    return queuedPoint ? [queuedPoint] : [];
  }

  const routedSample = parseNativeTabletSample(routedEvent);
  const mapped = eventToCanvasPoint(
    canvas,
    { clientX: routedSample.xPx, clientY: routedSample.yPx },
    rect
  );
  const idx = pointIndexRef.current++;
  latencyProfilerRef.current.markInputReceived(idx, nativeEvent);
  const queuedPoint = finalizeQueuedPoint({
    x: mapped.x,
    y: mapped.y,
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
  logTabletTrace('frontend.pointerup.pointerevent_consume', {
    pointer_id: nativeEvent.pointerId,
    phase: routedSample.phase,
    source: routedSample.source,
    client_x: routedSample.xPx,
    client_y: routedSample.yPx,
    mapped_canvas_x: mapped.x,
    mapped_canvas_y: mapped.y,
    pressure_0_1: routedSample.pressure,
    host_time_us: routedSample.hostTimeUs,
    device_time_us: routedSample.deviceTimeUs,
    session_owner: queuedPoint?.sessionOwner ?? null,
    ingress_path: queuedPoint?.ingressPath ?? null,
    seed_state: queuedPoint?.seedState ?? null,
  });
  return queuedPoint ? [queuedPoint] : [];
}

function finalizeClassicPointerUpTail(
  params: Pick<
    PointerStrokeCompletionParams,
    | 'nativeEvent'
    | 'lineMode'
    | 'classicGestureRef'
    | 'resolveClassicGesturePoint'
    | 'hasClassicGestureExceededAxisLockThreshold'
    | 'logClassicShiftDiag'
  > & {
    pointerUpCanvas: { x: number; y: number };
    queuedTailPoints: QueuedPoint[];
  }
): QueuedPoint[] {
  const {
    nativeEvent,
    lineMode,
    classicGestureRef,
    resolveClassicGesturePoint,
    hasClassicGestureExceededAxisLockThreshold,
    logClassicShiftDiag,
    pointerUpCanvas,
    queuedTailPoints,
  } = params;

  let nextQueuedTailPoints = queuedTailPoints;
  let classicPointerUpCanvas = pointerUpCanvas;
  if (nextQueuedTailPoints.length > 0) {
    const tailPoint = nextQueuedTailPoints[nextQueuedTailPoints.length - 1]!;
    classicPointerUpCanvas = { x: tailPoint.x, y: tailPoint.y };
  }

  const classicGesture = lineMode === 'classic' ? classicGestureRef.current : null;
  if (!classicGesture || classicGesture.pointerId !== nativeEvent.pointerId) {
    return nextQueuedTailPoints;
  }

  const movedBeforePointerUp = classicGesture.moved;
  if (
    hasClassicGestureExceededAxisLockThreshold(
      classicGesture,
      classicPointerUpCanvas.x,
      classicPointerUpCanvas.y
    )
  ) {
    classicGesture.moved = true;
  }
  logClassicShiftDiag(
    'pointerup.classic_finalize',
    {
      pointer_id: nativeEvent.pointerId,
      pointerup_canvas_x: classicPointerUpCanvas.x,
      pointerup_canvas_y: classicPointerUpCanvas.y,
      pointerup_dom_canvas_x: pointerUpCanvas.x,
      pointerup_dom_canvas_y: pointerUpCanvas.y,
      queued_tail_points_before: nextQueuedTailPoints.length,
      moved_before_pointerup: movedBeforePointerUp,
      moved_after_pointerup: classicGesture.moved,
    },
    classicGesture
  );
  if (classicGesture.moved) {
    nextQueuedTailPoints = nextQueuedTailPoints.map((point) => {
      const constrained = resolveClassicGesturePoint(nativeEvent.pointerId, point.x, point.y);
      return {
        ...point,
        x: constrained.x,
        y: constrained.y,
      };
    });
    logClassicShiftDiag(
      'pointerup.classic_drag_tail_constrained',
      {
        pointer_id: nativeEvent.pointerId,
        queued_tail_points_after: nextQueuedTailPoints.length,
      },
      classicGesture
    );
  } else if (classicGesture.anchor !== null) {
    nextQueuedTailPoints = [];
    logClassicShiftDiag(
      'pointerup.classic_click_tail_dropped',
      {
        pointer_id: nativeEvent.pointerId,
        queued_tail_points_after: nextQueuedTailPoints.length,
      },
      classicGesture
    );
  } else {
    logClassicShiftDiag(
      'pointerup.classic_no_drag',
      {
        pointer_id: nativeEvent.pointerId,
        queued_tail_points_after: nextQueuedTailPoints.length,
      },
      classicGesture
    );
  }

  return nextQueuedTailPoints;
}

export function processPointerStrokeCompletion(params: PointerStrokeCompletionParams): {
  heldByNativeTailGrace: boolean;
} {
  const {
    nativeEvent,
    completionPrefix,
    canvas,
    lineMode,
    pointIndexRef,
    latencyProfilerRef,
    strokeStateRef,
    consumeNativeRoutedPoints,
    routePointerIngressPoints,
    finalizeQueuedPoint,
    queuedPointSink,
    recordAcceptedNativeTailEvidence,
    resolveClassicGesturePoint,
    hasClassicGestureExceededAxisLockThreshold,
    logClassicShiftDiag,
    classicGestureRef,
    maybeHoldNativeTailTeardown,
    eventToCanvasPoint,
  } = params;

  const pointerUpCanvas = eventToCanvasPoint(canvas, nativeEvent, canvas.getBoundingClientRect());
  const tabletState = useTabletStore.getState();
  const shouldUseNativeBackend = isNativeTabletStreamingState(tabletState) && nativeEvent.isTrusted;

  let queuedTailPoints: QueuedPoint[] = [];
  let nativeBatchHasExplicitUp = false;
  if (shouldUseNativeBackend) {
    const nativeResult = collectNativePointerUpTailPoints({
      nativeEvent,
      canvas,
      pointIndexRef,
      latencyProfilerRef,
      consumeNativeRoutedPoints,
      finalizeQueuedPoint,
      recordAcceptedNativeTailEvidence,
      eventToCanvasPoint,
    });
    queuedTailPoints = nativeResult.queuedTailPoints;
    nativeBatchHasExplicitUp = nativeResult.nativeBatchHasExplicitUp;
  } else {
    queuedTailPoints = collectPointerEventUpTailPoints({
      nativeEvent,
      completionPrefix,
      canvas,
      pointIndexRef,
      latencyProfilerRef,
      routePointerIngressPoints,
      finalizeQueuedPoint,
      eventToCanvasPoint,
    });
  }

  if (
    shouldUseNativeBackend &&
    completionPrefix === 'pointerup' &&
    !nativeBatchHasExplicitUp &&
    maybeHoldNativeTailTeardown({
      trigger: 'dom_pointerup',
      stage: 'pointerup.dom_tail_grace',
      pointerId: nativeEvent.pointerId,
    })
  ) {
    return { heldByNativeTailGrace: true };
  }

  queuedTailPoints = finalizeClassicPointerUpTail({
    nativeEvent,
    lineMode,
    classicGestureRef,
    resolveClassicGesturePoint,
    hasClassicGestureExceededAxisLockThreshold,
    logClassicShiftDiag,
    pointerUpCanvas,
    queuedTailPoints,
  });

  queuedPointSink.pushManyByStrokeState(queuedTailPoints, strokeStateRef.current, {
    includeFinishing: true,
  });

  return { heldByNativeTailGrace: false };
}
