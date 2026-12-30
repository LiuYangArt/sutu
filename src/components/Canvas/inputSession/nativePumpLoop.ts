import type { MutableRefObject, RefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import { isStrokeTool, type ToolType } from '@/stores/tool';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { isNativeTabletStreamingState, parseNativeTabletSample } from '../inputUtils';
import { consumeNativePumpBatch } from './nativeIngressHandlers';
import type { QueuedPoint } from './types';

type NativePointRecord = Parameters<typeof parseNativeTabletSample>[0] & {
  pointer_id: number;
  stroke_id: number;
  seq: number;
};

interface StartNativePumpLoopParams {
  domPointerActivityTimeoutMs: number;
  focusIsolationRef: MutableRefObject<boolean>;
  isDrawingRef: MutableRefObject<boolean>;
  isPanningRef: MutableRefObject<boolean>;
  isZoomingRef: MutableRefObject<boolean>;
  lastDomPointerActivityMsRef: MutableRefObject<number>;
  sessionStartedWithoutTrustedDownRef: MutableRefObject<boolean>;
  usingRawInput: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pointIndexRef: MutableRefObject<number>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  currentTool: ToolType;
  spacePressedRef: MutableRefObject<boolean>;
  getNowMs: () => number;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  consumeNativeRoutedPoints: (stage: 'native_pump') => { events: NativePointRecord[] };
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
  recordNativePrimaryConsume: (stage: 'native_tick' | 'native_pump', count: number) => void;
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
  discardBufferedNativePoints: (reason: string) => void;
}

export function startNativePumpLoop(params: StartNativePumpLoopParams): () => void {
  const {
    domPointerActivityTimeoutMs,
    focusIsolationRef,
    isDrawingRef,
    isPanningRef,
    isZoomingRef,
    lastDomPointerActivityMsRef,
    sessionStartedWithoutTrustedDownRef,
    usingRawInput,
    strokeStateRef,
    pointIndexRef,
    lastInputPosRef,
    currentTool,
    spacePressedRef,
    getNowMs,
    canvasRef,
    consumeNativeRoutedPoints,
    bootstrapNativeStrokeFromIngress,
    finalizeQueuedPoint,
    queuedPointSink,
    recordAcceptedNativeTailEvidence,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    maybeHoldNativeTailTeardown,
    cancelPendingNativeTailGrace,
    resetNativeWaitRecoveryState,
    armStaleTailIsolation,
    buildNativeTeardownTracePayload,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    recordNativePrimaryConsume,
    eventToCanvasPoint,
    discardBufferedNativePoints,
  } = params;

  let rafId = 0;
  let cancelled = false;

  const tick = () => {
    if (cancelled) return;

    if (focusIsolationRef.current) {
      discardBufferedNativePoints('native_pump.focus_isolation_discard');
      rafId = requestAnimationFrame(tick);
      return;
    }

    const canvasInputLocked =
      useUiInteractionStore.getState().isCanvasInputLocked || isAppExitBlockingInput();
    if (canvasInputLocked && !isDrawingRef.current) {
      discardBufferedNativePoints('native_pump.canvas_lock_discard');
      rafId = requestAnimationFrame(tick);
      return;
    }

    const tabletState = useTabletStore.getState();
    const nativeBackendActive =
      isStrokeTool(currentTool) && isNativeTabletStreamingState(tabletState);
    const domInactiveForMs = getNowMs() - lastDomPointerActivityMsRef.current;
    const gestureOwnsPointer =
      spacePressedRef.current ||
      isPanningRef.current ||
      isZoomingRef.current ||
      currentTool === 'move';
    if (nativeBackendActive && gestureOwnsPointer) {
      consumeNativeRoutedPoints('native_pump');
      rafId = requestAnimationFrame(tick);
      return;
    }
    const allowPumpFallbackConsume =
      (
        window as typeof window & {
          __forceNativePumpFallback?: boolean;
        }
      ).__forceNativePumpFallback === true;
    const shouldPumpNative =
      nativeBackendActive &&
      allowPumpFallbackConsume &&
      !gestureOwnsPointer &&
      domInactiveForMs >= domPointerActivityTimeoutMs;

    if (shouldPumpNative) {
      const nativeBatch = consumeNativeRoutedPoints('native_pump');
      if (nativeBatch.events.length > 0) {
        recordNativePrimaryConsume('native_pump', nativeBatch.events.length);
        const canvas = canvasRef.current;
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          consumeNativePumpBatch({
            tabletState,
            canvas,
            rect,
            nativeBatchEvents: nativeBatch.events,
            domInactiveForMs,
            sessionStartedWithoutTrustedDownRef,
            isDrawingRef,
            bootstrapNativeStrokeFromIngress,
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
          });
        }
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
  return () => {
    cancelled = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
    }
  };
}
