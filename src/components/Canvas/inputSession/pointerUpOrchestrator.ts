import type { MutableRefObject, RefObject } from 'react';
import { isStrokeTool, type BrushLineMode, type ToolType } from '@/stores/tool';
import { buildNativeTailTraceFields, type NativeTailEvidenceSnapshot } from './nativeTailGrace';
import { handlePointerUpToolDispatch } from './pointerToolDispatch';
import { processPointerStrokeCompletion } from './pointerStrokeCompletion';
import { logTabletTrace } from '@/utils/tabletTrace';
import type { ClassicGestureState } from './classicShiftSession';
import type { QueuedPoint } from './types';

type CompletionPrefix = 'pointerup' | 'pointercancel' | 'lostpointercapture';

interface ProcessPointerUpOrchestratorParams {
  nativeEvent: PointerEvent;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  currentTool: ToolType;
  lineMode: BrushLineMode;
  isSelectionToolActive: boolean;
  isDrawingRef: MutableRefObject<boolean>;
  usingRawInput: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<{
    markInputReceived: (idx: number, evt: PointerEvent) => void;
  }>;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  isPanningRef: MutableRefObject<boolean>;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  activePointerIdRef: MutableRefObject<number | null>;
  setIsPanning: (isPanning: boolean) => void;
  getNowMs: () => number;
  markDomPointerActivity: () => void;
  getNativeTailEvidenceSnapshot: () => NativeTailEvidenceSnapshot;
  handleSelectionPointerUp: (
    canvasX: number,
    canvasY: number,
    completion: {
      reason: 'pointerup' | 'pointercancel' | 'lostpointercapture';
      pointerId: number;
    }
  ) => void;
  handleMovePointerUp: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleTransformPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  resetNativeWaitRecoveryState: () => void;
  cancelPendingNativeTailGrace: (reason: string) => boolean;
  maybeHoldNativeTailTeardown: (params: {
    trigger: 'dom_pointerup';
    stage: 'pointerup.dom_tail_grace';
    pointerId: number;
  }) => boolean;
  buildNativeTeardownTracePayload: (
    teardownReason: string,
    teardownTrigger: string
  ) => Record<string, unknown>;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
  consumeNativeRoutedPoints: (stage: 'pointerup') => {
    events: Array<
      Parameters<typeof import('../inputUtils').parseNativeTabletSample>[0] & {
        pointer_id: number;
        stroke_id: number;
        seq: number;
      }
    >;
  };
  routePointerIngressPoints: (
    stage:
      | 'pointerup.pointerevent'
      | 'pointercancel.pointerevent'
      | 'lostpointercapture.pointerevent',
    points: Array<Record<string, unknown>>
  ) => { events: Array<Parameters<typeof import('../inputUtils').parseNativeTabletSample>[0]> };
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
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
}

export function processPointerUpOrchestrator(params: ProcessPointerUpOrchestratorParams): void {
  const {
    nativeEvent,
    canvasRef,
    currentTool,
    lineMode,
    isSelectionToolActive,
    isDrawingRef,
    usingRawInput,
    strokeStateRef,
    pointIndexRef,
    latencyProfilerRef,
    classicGestureRef,
    isPanningRef,
    panStartRef,
    isZoomingRef,
    zoomStartRef,
    activePointerIdRef,
    setIsPanning,
    getNowMs,
    markDomPointerActivity,
    getNativeTailEvidenceSnapshot,
    handleSelectionPointerUp,
    handleMovePointerUp,
    handleGradientPointerUp,
    handleTransformPointerUp,
    resetNativeWaitRecoveryState,
    cancelPendingNativeTailGrace,
    maybeHoldNativeTailTeardown,
    buildNativeTeardownTracePayload,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    consumeNativeRoutedPoints,
    routePointerIngressPoints,
    finalizeQueuedPoint,
    queuedPointSink,
    recordAcceptedNativeTailEvidence,
    resolveClassicGesturePoint,
    hasClassicGestureExceededAxisLockThreshold,
    logClassicShiftDiag,
    eventToCanvasPoint,
  } = params;

  const completionPrefix: CompletionPrefix =
    nativeEvent.type === 'pointercancel'
      ? 'pointercancel'
      : nativeEvent.type === 'lostpointercapture'
        ? 'lostpointercapture'
        : 'pointerup';

  markDomPointerActivity();
  const activePointerId = activePointerIdRef.current;
  if (
    isSelectionToolActive &&
    activePointerId === null &&
    completionPrefix === 'lostpointercapture'
  ) {
    return;
  }
  if (activePointerId !== null && nativeEvent.pointerId !== activePointerId) {
    return;
  }
  const pointerUpDomNowMs = getNowMs();
  logTabletTrace('frontend.pointerup.dom', {
    pointer_id: nativeEvent.pointerId,
    active_pointer_id: activePointerId,
    client_x: nativeEvent.clientX,
    client_y: nativeEvent.clientY,
    screen_x: nativeEvent.screenX,
    screen_y: nativeEvent.screenY,
    pressure: nativeEvent.pressure,
    tilt_x_deg: nativeEvent.tiltX,
    tilt_y_deg: nativeEvent.tiltY,
    twist_deg: nativeEvent.twist,
    event_type: nativeEvent.type,
    is_trusted: nativeEvent.isTrusted,
    ...buildNativeTailTraceFields(pointerUpDomNowMs, getNativeTailEvidenceSnapshot()),
  });

  if (
    handlePointerUpToolDispatch({
      nativeEvent,
      completionPrefix,
      canvasRef,
      currentTool,
      isPanningRef,
      setIsPanning,
      panStartRef,
      isZoomingRef,
      zoomStartRef,
      isSelectionToolActive,
      handleSelectionPointerUp,
      handleMovePointerUp,
      handleGradientPointerUp,
      handleTransformPointerUp,
      teardownUnifiedIngressStroke,
      endPointerSession,
      eventToCanvasPoint,
    })
  ) {
    return;
  }

  if (isStrokeTool(currentTool)) {
    if (isDrawingRef.current) {
      const canvas = canvasRef.current;
      if (canvas) {
        const completionResult = processPointerStrokeCompletion({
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
        });
        if (completionResult.heldByNativeTailGrace) {
          return;
        }
      }
    }
  }

  cancelPendingNativeTailGrace('dom_pointerup_complete');
  usingRawInput.current = false;
  resetNativeWaitRecoveryState();
  teardownUnifiedIngressStroke(
    `${completionPrefix}.complete`,
    buildNativeTeardownTracePayload(`${completionPrefix}_complete`, completionPrefix)
  );
  endPointerSession(nativeEvent.pointerId);
  void requestFinishCurrentStroke();
}
