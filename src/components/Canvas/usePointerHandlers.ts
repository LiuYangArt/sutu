import { useCallback, useEffect, useRef, type RefObject, type MutableRefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode, ToolType } from '@/stores/tool';
import { Layer } from '@/stores/document';
import { useFileStore } from '@/stores/file';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { LayerRenderer } from '@/utils/layerRenderer';
import { getCurrentWindow, isTauriRuntime } from '@/platform/adapter';
import {
  isNativeTabletStreamingState,
  mapNativeWindowPxToCanvasPoint,
  parseNativeTabletSample,
  parsePointerEventSample,
  resolveStreamingBackendName,
  resolveNativeStrokePoints,
} from './inputUtils';
import { clientToCanvasPoint } from './canvasGeometry';
import {
  getMostRecentTabletTrace,
  isTabletInputTraceEnabled,
  logTabletTrace,
} from '@/utils/tabletTrace';
import { useUnifiedInputIngress, createIngressGateStateV3 } from './useUnifiedInputIngress';
import { bindNativeSeedToDomPointerDown } from './inputSession/nativeSeedBinding';
import { useNativeBufferControl } from './inputSession/nativeBufferControl';
import { teardownSessionWithFinish } from './inputSession/nativeTeardown';
import {
  buildNativeTailTraceFields,
  NATIVE_TAIL_GRACE_WINDOW_MS,
  shouldHoldNativeTailGrace,
  type NativeTailEvidenceSnapshot,
  type NativeTailGracePhase,
  type NativeTailGraceSource,
  type NativeTailMovementEvidence,
  type NativeTailPointEvidence,
  type NativeTailGraceTrigger,
} from './inputSession/nativeTailGrace';
import { useInputSessionCoordinator } from './inputSession/useInputSessionCoordinator';
import { StationaryJitterFilter } from './inputSession/StationaryJitterFilter';
import type {
  InputSessionDropReasonLabel,
  InputSessionIngressPathLabel,
  InputSessionOwnerLabel,
  InputSessionSeedStateLabel,
} from './inputSession/types';

function pointerEventToCanvasPoint(
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
): { x: number; y: number } {
  return clientToCanvasPoint(canvas, event.clientX, event.clientY, rect);
}

function getDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function normalizedPointerDownPhysicalX(event: Pick<PointerEvent, 'clientX'>): number {
  const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
  return clientX * getDevicePixelRatio();
}

function normalizedPointerDownPhysicalY(event: Pick<PointerEvent, 'clientY'>): number {
  const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
  return clientY * getDevicePixelRatio();
}

interface QueuedPoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  hostTimeUs: number;
  deviceTimeUs: number;
  physicalXPx?: number;
  physicalYPx?: number;
  pointIndex: number;
  sessionOwner?: InputSessionOwnerLabel;
  ingressPath?: InputSessionIngressPathLabel;
  seedState?: InputSessionSeedStateLabel;
}

interface PendingNativeTailGraceState {
  timeoutId: ReturnType<typeof setTimeout> | null;
  pointerId: number | null;
  stage: string;
  trigger: NativeTailGraceTrigger;
  scheduledAtMs: number;
  deadlineAtMs: number;
}

function createDefaultPendingNativeTailGraceState(): PendingNativeTailGraceState {
  return {
    timeoutId: null,
    pointerId: null,
    stage: '',
    trigger: 'dom_pointerup',
    scheduledAtMs: 0,
    deadlineAtMs: 0,
  };
}

interface UsePointerHandlersParams {
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  useGpuDisplay: boolean;
  sampleGpuPixelColor?: (canvasX: number, canvasY: number) => Promise<string | null>;
  currentTool: ToolType;
  scale: number;
  spacePressed: boolean;
  isPanning: boolean;
  setIsPanning: (isPanning: boolean) => void;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  pan: (deltaX: number, deltaY: number) => void;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  setBrushColor: (color: string) => void;
  width: number;
  height: number;
  layers: Layer[];
  activeLayerId: string | null;
  captureBeforeImage: () => Promise<void>;
  initializeBrushStroke: () => Promise<void>;
  finishCurrentStroke: () => Promise<void>;
  isSelectionToolActive: boolean;
  handleSelectionPointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleSelectionPointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleSelectionPointerUp: (canvasX: number, canvasY: number) => void;
  handleMovePointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleMovePointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleMovePointerUp: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerMove?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleGradientPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleTransformPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleTransformPointerMove?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleTransformPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  updateShiftLineCursor: (x: number, y: number) => void;
  lockShiftLine: (point: { x: number; y: number }) => void;
  constrainShiftLinePoint: (x: number, y: number) => { x: number; y: number };
  getShiftLineAnchor: () => { x: number; y: number; pressure: number } | null;
  lineMode: BrushLineMode;
  usingRawInput: MutableRefObject<boolean>;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingPointsRef: MutableRefObject<QueuedPoint[]>;
  inputQueueRef: MutableRefObject<QueuedPoint[]>;
  pointIndexRef: MutableRefObject<number>;
  pendingEndRef: MutableRefObject<boolean>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  onBeforeCanvasMutation?: () => void;
}

interface EyedropperSessionState {
  active: boolean;
  pointerId: number | null;
  token: number;
}

type ClassicAxis = 'horizontal' | 'vertical';

interface ClassicGestureState {
  pointerId: number;
  down: { x: number; y: number };
  anchor: { x: number; y: number; pressure: number } | null;
  deferClickCandidate: boolean;
  downPressure: number | null;
  moved: boolean;
  axis: ClassicAxis | null;
  constraintActive: boolean;
}

function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser';
}

function isEventInsideContainer(container: HTMLDivElement | null, event: PointerEvent): boolean {
  if (!container) return false;
  const target = event.target;
  return target instanceof Node ? container.contains(target) : false;
}

function normalizeBackendSessionKey(backendName: string | null): string {
  if (typeof backendName !== 'string' || backendName.length <= 0) {
    return 'none';
  }
  return backendName.toLowerCase();
}

function resolvePointerEventHostTimeUsForSeed(evt: Pick<PointerEvent, 'timeStamp'>): number {
  if (typeof evt.timeStamp === 'number' && Number.isFinite(evt.timeStamp) && evt.timeStamp >= 0) {
    const perf = typeof performance !== 'undefined' ? performance : null;
    const timeOrigin =
      perf && typeof perf.timeOrigin === 'number' && Number.isFinite(perf.timeOrigin)
        ? perf.timeOrigin
        : null;
    if (typeof timeOrigin === 'number' && timeOrigin > 0) {
      return Math.max(0, Math.round((timeOrigin + evt.timeStamp) * 1000));
    }
    return Math.max(0, Math.round(evt.timeStamp * 1000));
  }
  return Math.max(0, Math.round(Date.now() * 1000));
}

function clampUnitPressure(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(0, Math.min(1, fallback));
  }
  return Math.max(0, Math.min(1, value));
}

type ClassicShiftDiagWindow = Window & {
  __classicShiftDiag?: boolean;
};

function isClassicShiftDiagEnabled(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return (window as ClassicShiftDiagWindow).__classicShiftDiag === true;
}

function serializeClassicGestureForDiag(
  gesture: ClassicGestureState | null
): Record<string, unknown> {
  if (!gesture) {
    return { gesture: null };
  }
  return {
    gesture_pointer_id: gesture.pointerId,
    gesture_down_x: gesture.down.x,
    gesture_down_y: gesture.down.y,
    gesture_anchor_x: gesture.anchor?.x ?? null,
    gesture_anchor_y: gesture.anchor?.y ?? null,
    gesture_anchor_pressure: gesture.anchor?.pressure ?? null,
    gesture_defer_click_candidate: gesture.deferClickCandidate,
    gesture_down_pressure: gesture.downPressure,
    gesture_moved: gesture.moved,
    gesture_axis: gesture.axis ?? null,
    gesture_constraint_active: gesture.constraintActive,
  };
}

function logClassicShiftDiag(
  scope: string,
  payload: Record<string, unknown>,
  gesture?: ClassicGestureState | null
): void {
  if (!isClassicShiftDiagEnabled()) {
    return;
  }
  const record =
    gesture === undefined ? payload : { ...payload, ...serializeClassicGestureForDiag(gesture) };
  logTabletTrace(`frontend.classic_shift.${scope}`, record);
  if (!isTabletInputTraceEnabled()) {
    // eslint-disable-next-line no-console
    console.info(`[ClassicShiftDiag][${scope}]`, record);
  }
}

export function usePointerHandlers({
  containerRef,
  canvasRef,
  layerRendererRef,
  useGpuDisplay,
  sampleGpuPixelColor,
  currentTool,
  scale,
  spacePressed,
  isPanning,
  setIsPanning,
  panStartRef,
  pan,
  isZoomingRef,
  zoomStartRef,
  setScale,
  setBrushColor,
  width,
  height,
  layers,
  activeLayerId,
  captureBeforeImage,
  initializeBrushStroke,
  finishCurrentStroke,
  isSelectionToolActive,
  handleSelectionPointerDown,
  handleSelectionPointerMove,
  handleSelectionPointerUp,
  handleMovePointerDown,
  handleMovePointerMove,
  handleMovePointerUp,
  handleGradientPointerDown,
  handleGradientPointerMove,
  handleGradientPointerUp,
  handleTransformPointerDown,
  handleTransformPointerMove,
  handleTransformPointerUp,
  updateShiftLineCursor,
  lockShiftLine,
  constrainShiftLinePoint,
  getShiftLineAnchor,
  lineMode,
  usingRawInput,
  isDrawingRef,
  strokeStateRef,
  pendingPointsRef,
  inputQueueRef,
  pointIndexRef,
  pendingEndRef,
  lastInputPosRef,
  latencyProfilerRef,
  onBeforeCanvasMutation,
}: UsePointerHandlersParams) {
  const DOM_POINTER_ACTIVITY_TIMEOUT_MS = 24;
  const CLASSIC_SHIFT_AXIS_LOCK_THRESHOLD_SCREEN_PX = 4;
  const CLASSIC_SHIFT_CLICK_CANCEL_THRESHOLD_SCREEN_PX = 18;
  const DUPLICATE_POINTERDOWN_IGNORE_WINDOW_MS = 120;
  const NATIVE_SEED_MAX_TIME_DELTA_US = 300_000;
  const NATIVE_SEED_MAX_DISTANCE_PX = 180;
  const NATIVE_WAIT_REBASE_STREAK_THRESHOLD = 6;
  const NATIVE_WAIT_REBASE_COOLDOWN_MS = 120;
  const activePointerIdRef = useRef<number | null>(null);
  const activeSessionBackendRef = useRef<string | null>(null);
  const sessionStartedWithoutTrustedDownRef = useRef<boolean>(false);
  const lastTrustedPointerDownAtMsRef = useRef<number>(-Infinity);
  const nonCanvasPointerIdsRef = useRef<Set<number>>(new Set());
  const isPanningRef = useRef(isPanning);
  const currentToolRef = useRef(currentTool);
  const lineModeRef = useRef(lineMode);
  const finishingStrokePromiseRef = useRef<Promise<void> | null>(null);
  const strokeBootstrapPromiseRef = useRef<Promise<void> | null>(null);
  const nativeMissingInputStreakRef = useRef(0);
  const nativeWaitInputStreakRef = useRef(0);
  const nativeWaitRebaseCooldownUntilMsRef = useRef(0);
  const nativeConsumeCountersRef = useRef({
    nativeTickConsumeCount: 0,
    nativePumpConsumeCount: 0,
  });
  const currentStrokeDownRef = useRef<{ x: number; y: number } | null>(null);
  const classicGestureRef = useRef<ClassicGestureState | null>(null);
  const classicShiftPressedRef = useRef(false);
  const focusIsolationRef = useRef<boolean>(false);
  // Only track DOM contact-session activity; hover moves must not suppress native pump.
  const lastDomPointerActivityMsRef = useRef(0);
  const eyedropperSessionRef = useRef<EyedropperSessionState>({
    active: false,
    pointerId: null,
    token: 0,
  });
  const eyedropperLatestPointRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const eyedropperRafRef = useRef<number | null>(null);
  const eyedropperSamplingInFlightRef = useRef(false);
  const eyedropperLastPixelRef = useRef<{ x: number; y: number } | null>(null);
  const stationaryJitterFilterRef = useRef(new StationaryJitterFilter());
  const nativeTailEvidenceRef = useRef<{
    lastNativeConsume: NativeTailPointEvidence | null;
    lastPositivePressure: NativeTailPointEvidence | null;
    lastMovement: NativeTailMovementEvidence | null;
  }>({
    lastNativeConsume: null,
    lastPositivePressure: null,
    lastMovement: null,
  });
  const pendingNativeTailGraceRef = useRef<PendingNativeTailGraceState>(
    createDefaultPendingNativeTailGraceState()
  );
  const {
    clearSessionLaneMeta,
    getDecisionLabels,
    getSessionLaneMeta,
    recordLowPressureAccepted,
    recordLowPressureSessionDrop,
    setDomSeededSession,
    setNativeFallbackSession,
  } = useInputSessionCoordinator();
  const resetNativeTailEvidence = useCallback(() => {
    nativeTailEvidenceRef.current = {
      lastNativeConsume: null,
      lastPositivePressure: null,
      lastMovement: null,
    };
  }, []);

  const attachSessionMetaToQueuedPoint = useCallback(
    (point: QueuedPoint): QueuedPoint => {
      const laneMeta = getSessionLaneMeta();
      return {
        ...point,
        sessionOwner: laneMeta.sessionOwner,
        ingressPath: laneMeta.ingressPath,
        seedState: laneMeta.seedState,
      };
    },
    [getSessionLaneMeta]
  );

  const recordQueuedPointLowPressure = useCallback(
    (point: QueuedPoint): void => {
      recordLowPressureAccepted({
        pointIndex: point.pointIndex,
        source: point.source,
        phase: point.phase,
        pressure01: point.pressure,
        hostTimeUs: point.hostTimeUs,
        deviceTimeUs: point.deviceTimeUs,
      });
    },
    [recordLowPressureAccepted]
  );

  const shouldAcceptQueuedPoint = useCallback((point: QueuedPoint): boolean => {
    const decision = stationaryJitterFilterRef.current.evaluate(point);
    if (decision.event) {
      const payload = {
        source: point.source,
        phase: point.phase,
        pressure_0_1: point.pressure,
        displacement_physical_px: decision.event.displacementPhysicalPx,
        threshold: decision.event.threshold,
        session_owner: point.sessionOwner ?? null,
        ingress_path: point.ingressPath ?? null,
        seed_state: point.seedState ?? null,
      };
      logTabletTrace(
        decision.event.type === 'drop'
          ? 'frontend.ingress.stationary_jitter_drop'
          : 'frontend.ingress.stationary_jitter_release',
        payload
      );
    }
    return decision.accepted;
  }, []);

  const recordSessionDrop = useCallback(
    (
      dropReason: InputSessionDropReasonLabel,
      payload: { pressure01: number; pointerId: number }
    ) => {
      recordLowPressureSessionDrop({
        pressure01: payload.pressure01,
        dropReason,
        pointerId: payload.pointerId,
      });
    },
    [recordLowPressureSessionDrop]
  );

  const recordNativePrimaryConsume = useCallback(
    (ingressPath: 'native_tick' | 'native_pump', consumedCount: number): void => {
      if (!Number.isFinite(consumedCount) || consumedCount <= 0) {
        return;
      }
      const counters = nativeConsumeCountersRef.current;
      if (ingressPath === 'native_pump') {
        counters.nativePumpConsumeCount += consumedCount;
      } else {
        counters.nativeTickConsumeCount += consumedCount;
      }
      const total = counters.nativeTickConsumeCount + counters.nativePumpConsumeCount;
      const pumpRate = total > 0 ? counters.nativePumpConsumeCount / total : 0;
      logTabletTrace('frontend.metrics.native_pump_primary_consume_rate', {
        ingress_path: ingressPath,
        consumed_count: consumedCount,
        native_tick_consume_count: counters.nativeTickConsumeCount,
        native_pump_consume_count: counters.nativePumpConsumeCount,
        native_pump_primary_consume_rate: pumpRate,
      });
    },
    []
  );

  const finalizeQueuedPoint = useCallback(
    (point: QueuedPoint): QueuedPoint | null => {
      const pointWithSession = attachSessionMetaToQueuedPoint(point);
      if (!shouldAcceptQueuedPoint(pointWithSession)) {
        return null;
      }
      recordQueuedPointLowPressure(pointWithSession);
      return pointWithSession;
    },
    [attachSessionMetaToQueuedPoint, recordQueuedPointLowPressure, shouldAcceptQueuedPoint]
  );

  useEffect(() => {
    isPanningRef.current = isPanning;
  }, [isPanning]);

  useEffect(() => {
    currentToolRef.current = currentTool;
  }, [currentTool]);

  useEffect(() => {
    lineModeRef.current = lineMode;
  }, [lineMode]);

  const getClassicThresholdsCanvasPx = useCallback(() => {
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    return {
      axisLock: CLASSIC_SHIFT_AXIS_LOCK_THRESHOLD_SCREEN_PX / safeScale,
      clickCancel: CLASSIC_SHIFT_CLICK_CANCEL_THRESHOLD_SCREEN_PX / safeScale,
    };
  }, [scale]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Shift') {
        return;
      }
      classicShiftPressedRef.current = true;
      if (lineModeRef.current !== 'classic') {
        logClassicShiftDiag('keydown.skip_non_classic_mode', {
          line_mode: lineModeRef.current,
          drawing_active: isDrawingRef.current,
          active_pointer_id: activePointerIdRef.current,
        });
        return;
      }
      if (!isStrokeTool(currentToolRef.current) || !isDrawingRef.current) {
        logClassicShiftDiag('keydown.skip_not_active_stroke', {
          line_mode: lineModeRef.current,
          current_tool: currentToolRef.current,
          drawing_active: isDrawingRef.current,
          active_pointer_id: activePointerIdRef.current,
        });
        return;
      }
      const pointerId = activePointerIdRef.current;
      const latestPoint = lastInputPosRef.current;
      if (pointerId === null || latestPoint === null) {
        logClassicShiftDiag('keydown.skip_missing_pointer_state', {
          pointer_id: pointerId,
          has_latest_point: latestPoint !== null,
          current_stroke_down_exists: currentStrokeDownRef.current !== null,
        });
        return;
      }
      const existing = classicGestureRef.current;
      if (existing && existing.pointerId === pointerId && existing.constraintActive) {
        logClassicShiftDiag(
          'keydown.skip_constraint_already_active',
          {
            pointer_id: pointerId,
          },
          existing
        );
        return;
      }
      const tabletState = useTabletStore.getState();
      const livePressure = tabletState.currentPoint?.pressure;
      const downPressure =
        typeof livePressure === 'number' && Number.isFinite(livePressure) ? livePressure : null;
      const strokeDown = currentStrokeDownRef.current ?? latestPoint;
      const dx = latestPoint.x - strokeDown.x;
      const dy = latestPoint.y - strokeDown.y;
      const { clickCancel } = getClassicThresholdsCanvasPx();
      const movedSinceStrokeStart = dx * dx + dy * dy >= clickCancel * clickCancel;
      const anchorCandidate = !movedSinceStrokeStart ? getShiftLineAnchor() : null;
      classicGestureRef.current = {
        pointerId,
        down: { x: latestPoint.x, y: latestPoint.y },
        anchor: anchorCandidate,
        deferClickCandidate: false,
        downPressure,
        moved: false,
        axis: null,
        constraintActive: true,
      };
      logClassicShiftDiag(
        'keydown.activate_constraint',
        {
          pointer_id: pointerId,
          latest_x: latestPoint.x,
          latest_y: latestPoint.y,
          stroke_down_x: strokeDown.x,
          stroke_down_y: strokeDown.y,
          moved_since_stroke_start: movedSinceStrokeStart,
          click_cancel_threshold_canvas_px: clickCancel,
          anchor_exists: anchorCandidate !== null,
        },
        classicGestureRef.current
      );
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Shift') {
        return;
      }
      const gestureBeforeRelease = classicGestureRef.current;
      classicShiftPressedRef.current = false;
      if (classicGestureRef.current) {
        classicGestureRef.current.constraintActive = false;
        classicGestureRef.current.axis = null;
      }
      logClassicShiftDiag(
        'keyup.release_constraint',
        {
          had_gesture_before_release: gestureBeforeRelease !== null,
          active_pointer_id: activePointerIdRef.current,
        },
        classicGestureRef.current
      );
    };

    const handleBlur = () => {
      logClassicShiftDiag(
        'window.blur_reset',
        {
          active_pointer_id: activePointerIdRef.current,
        },
        classicGestureRef.current
      );
      classicShiftPressedRef.current = false;
      classicGestureRef.current = null;
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [getClassicThresholdsCanvasPx, getShiftLineAnchor, isDrawingRef, lastInputPosRef]);

  const setActivePointerId = useCallback((pointerId: number) => {
    activePointerIdRef.current = pointerId;
  }, []);

  const clearActivePointerId = useCallback((pointerId?: number) => {
    if (typeof pointerId === 'number' && activePointerIdRef.current !== pointerId) {
      return false;
    }
    activePointerIdRef.current = null;
    return true;
  }, []);

  const trySetPointerCapture = useCallback(
    (pointerId: number, isTrusted: boolean) => {
      if (!isTrusted) return;
      const container = containerRef.current;
      if (!container) return;
      try {
        container.setPointerCapture(pointerId);
      } catch {
        // Ignore invalid pointer capture on platform/browser edge cases.
      }
    },
    [containerRef]
  );

  const tryReleasePointerCapture = useCallback(
    (pointerId: number | null) => {
      const container = containerRef.current;
      if (!container || pointerId === null) return;
      try {
        container.releasePointerCapture(pointerId);
      } catch {
        // Ignore invalid pointer release on platform/browser edge cases.
      }
    },
    [containerRef]
  );

  const resetNativeWaitRecoveryState = useCallback(() => {
    nativeMissingInputStreakRef.current = 0;
    nativeWaitInputStreakRef.current = 0;
    nativeWaitRebaseCooldownUntilMsRef.current = 0;
  }, []);

  const beginPointerSession = useCallback(
    (pointerId: number, isTrusted: boolean) => {
      const tabletState = useTabletStore.getState();
      activeSessionBackendRef.current = normalizeBackendSessionKey(
        resolveStreamingBackendName(tabletState.activeBackend, tabletState.backend)
      );
      if (isTrusted) {
        lastTrustedPointerDownAtMsRef.current =
          typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
      }
      sessionStartedWithoutTrustedDownRef.current = !isTrusted;
      setActivePointerId(pointerId);
      trySetPointerCapture(pointerId, isTrusted);
      resetNativeWaitRecoveryState();
      resetNativeTailEvidence();
    },
    [
      resetNativeTailEvidence,
      resetNativeWaitRecoveryState,
      setActivePointerId,
      trySetPointerCapture,
    ]
  );

  const resetEyedropperSamplingState = useCallback(() => {
    if (eyedropperRafRef.current !== null) {
      cancelAnimationFrame(eyedropperRafRef.current);
      eyedropperRafRef.current = null;
    }
    eyedropperLatestPointRef.current = null;
    eyedropperSamplingInFlightRef.current = false;
    eyedropperLastPixelRef.current = null;
  }, []);

  const invalidateEyedropperSession = useCallback(
    (pointerId?: number) => {
      const session = eyedropperSessionRef.current;
      if (
        typeof pointerId === 'number' &&
        session.pointerId !== null &&
        session.pointerId !== pointerId
      ) {
        return;
      }
      eyedropperSessionRef.current = {
        active: false,
        pointerId: null,
        token: session.token + 1,
      };
      resetEyedropperSamplingState();
    },
    [resetEyedropperSamplingState]
  );

  const endPointerSession = useCallback(
    (pointerId?: number) => {
      const pendingTailGrace = pendingNativeTailGraceRef.current;
      if (pendingTailGrace.timeoutId !== null) {
        clearTimeout(pendingTailGrace.timeoutId);
        pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
      }
      const releaseId =
        typeof pointerId === 'number' ? pointerId : (activePointerIdRef.current ?? null);
      tryReleasePointerCapture(releaseId);
      const didClear = clearActivePointerId(pointerId);
      if (didClear) {
        currentStrokeDownRef.current = null;
        classicGestureRef.current = null;
        activeSessionBackendRef.current = null;
        sessionStartedWithoutTrustedDownRef.current = false;
        clearSessionLaneMeta();
        invalidateEyedropperSession();
        resetNativeWaitRecoveryState();
        resetNativeTailEvidence();
      }
    },
    [
      clearActivePointerId,
      clearSessionLaneMeta,
      invalidateEyedropperSession,
      resetNativeTailEvidence,
      resetNativeWaitRecoveryState,
      tryReleasePointerCapture,
    ]
  );

  const requestFinishCurrentStroke = useCallback((): Promise<void> => {
    if (finishingStrokePromiseRef.current) {
      return finishingStrokePromiseRef.current;
    }
    const pending = (async () => {
      try {
        await finishCurrentStroke();
        const bootstrapPromise = strokeBootstrapPromiseRef.current;
        if (bootstrapPromise) {
          await bootstrapPromise;
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[Pointer] finishCurrentStroke failed', error);
      }
    })().finally(() => {
      if (finishingStrokePromiseRef.current === pending) {
        finishingStrokePromiseRef.current = null;
      }
    });
    finishingStrokePromiseRef.current = pending;
    return pending;
  }, [finishCurrentStroke]);

  const runStrokeBootstrap = useCallback((task: () => Promise<void>): Promise<void> => {
    const pending = (async () => {
      await task();
    })().finally(() => {
      if (strokeBootstrapPromiseRef.current === pending) {
        strokeBootstrapPromiseRef.current = null;
      }
    });
    strokeBootstrapPromiseRef.current = pending;
    return pending;
  }, []);

  const getNowMs = useCallback((): number => {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }, []);

  const markDomPointerActivity = useCallback(() => {
    lastDomPointerActivityMsRef.current = getNowMs();
  }, [getNowMs]);
  const getIngressGateState = useCallback(() => {
    return createIngressGateStateV3({
      spacePressed,
      isPanning: isPanningRef.current,
      isZooming: isZoomingRef.current,
      currentTool,
      isCanvasInputLocked: useUiInteractionStore.getState().isCanvasInputLocked,
    });
  }, [currentTool, spacePressed, isZoomingRef]);

  const {
    consumeNativeRoutedPoints,
    discardNativeRoutedPoints,
    endUnifiedStroke,
    armStaleTailIsolation,
    getCursorSnapshot: getIngressCursorSnapshot,
    resetUnifiedIngress: resetNativeSessionRouter,
    routePointerIngressPoints,
  } = useUnifiedInputIngress({
    getGateState: getIngressGateState,
  });

  const teardownUnifiedIngressStroke = useCallback(
    (stage: string, payload?: Record<string, unknown>) => {
      endUnifiedStroke(stage, payload);
    },
    [endUnifiedStroke]
  );

  const resolveLatestDabEmitTrace = useCallback((): {
    hostTimeUs: number | null;
    tracePerfMs: number | null;
  } => {
    const snapshot = getMostRecentTabletTrace(['frontend.canvas.dab_emit']);
    const record = snapshot?.record;
    const hostTimeUs =
      record && typeof record.host_time_us === 'number' && Number.isFinite(record.host_time_us)
        ? record.host_time_us
        : null;
    const tracePerfMs =
      record && typeof record.trace_perf_ms === 'number' && Number.isFinite(record.trace_perf_ms)
        ? record.trace_perf_ms
        : null;
    return { hostTimeUs, tracePerfMs };
  }, []);

  const getNativeTailEvidenceSnapshot = useCallback((): NativeTailEvidenceSnapshot => {
    const cursor = getIngressCursorSnapshot();
    const tabletState = useTabletStore.getState();
    const latestDabEmit = resolveLatestDabEmitTrace();
    const fallbackActiveSource =
      activeSessionBackendRef.current === 'wintab' ||
      activeSessionBackendRef.current === 'macnative'
        ? activeSessionBackendRef.current
        : null;
    return {
      activeStrokeId: cursor.activeStrokeId,
      activeSource: cursor.activeSource ?? fallbackActiveSource,
      activePointerId: activePointerIdRef.current,
      inProximity: typeof tabletState.inProximity === 'boolean' ? tabletState.inProximity : null,
      lastNativeConsume: nativeTailEvidenceRef.current.lastNativeConsume,
      lastPositivePressure: nativeTailEvidenceRef.current.lastPositivePressure,
      lastMovement: nativeTailEvidenceRef.current.lastMovement,
      lastDabEmitHostTimeUs: latestDabEmit.hostTimeUs,
      lastDabEmitTracePerfMs: latestDabEmit.tracePerfMs,
    };
  }, [getIngressCursorSnapshot, resolveLatestDabEmitTrace]);

  const noteAcceptedNativeEvidence = useCallback(
    (input: {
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
    }) => {
      if (input.source !== 'wintab' && input.source !== 'macnative') {
        return;
      }
      if (input.phase !== 'down' && input.phase !== 'move' && input.phase !== 'up') {
        return;
      }

      const observedAtMs = getNowMs();
      const physicalXPx =
        typeof input.physicalXPx === 'number' && Number.isFinite(input.physicalXPx)
          ? input.physicalXPx
          : input.fallbackXPx;
      const physicalYPx =
        typeof input.physicalYPx === 'number' && Number.isFinite(input.physicalYPx)
          ? input.physicalYPx
          : input.fallbackYPx;
      const nextEvidence: NativeTailPointEvidence = {
        source: input.source as NativeTailGraceSource,
        pointerId: input.pointerId,
        strokeId: input.strokeId,
        phase: input.phase as NativeTailGracePhase,
        pressure: input.pressure,
        hostTimeUs: input.hostTimeUs,
        deviceTimeUs: input.deviceTimeUs,
        observedAtMs,
        physicalXPx,
        physicalYPx,
        mappedCanvasX: input.mappedCanvasX,
        mappedCanvasY: input.mappedCanvasY,
      };

      const previousEvidence = nativeTailEvidenceRef.current.lastNativeConsume;
      if (
        previousEvidence &&
        previousEvidence.pointerId === nextEvidence.pointerId &&
        previousEvidence.strokeId === nextEvidence.strokeId &&
        nextEvidence.phase !== 'up'
      ) {
        const dx = nextEvidence.physicalXPx - previousEvidence.physicalXPx;
        const dy = nextEvidence.physicalYPx - previousEvidence.physicalYPx;
        const displacementPhysicalPx = Math.hypot(dx, dy);
        if (Number.isFinite(displacementPhysicalPx) && displacementPhysicalPx > 0) {
          nativeTailEvidenceRef.current.lastMovement = {
            pointerId: nextEvidence.pointerId,
            strokeId: nextEvidence.strokeId,
            hostTimeUs: nextEvidence.hostTimeUs,
            observedAtMs,
            displacementPhysicalPx,
          };
        }
      }

      nativeTailEvidenceRef.current.lastNativeConsume = nextEvidence;
      if (nextEvidence.phase !== 'up' && nextEvidence.pressure > 0) {
        nativeTailEvidenceRef.current.lastPositivePressure = nextEvidence;
      }
    },
    [getNowMs]
  );

  const cancelPendingNativeTailGrace = useCallback(
    (reason: string) => {
      const pending = pendingNativeTailGraceRef.current;
      if (pending.timeoutId === null) {
        return false;
      }
      clearTimeout(pending.timeoutId);
      const nowMs = getNowMs();
      logTabletTrace('frontend.ingress.native_tail_grace_cancel', {
        reason,
        stage: pending.stage,
        pointer_id: pending.pointerId,
        trigger: pending.trigger,
        remaining_ms: Math.max(0, pending.deadlineAtMs - nowMs),
        ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
      });
      pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
      return true;
    },
    [getNowMs, getNativeTailEvidenceSnapshot]
  );

  const buildNativeTeardownTracePayload = useCallback(
    (teardownReason: string, teardownTrigger: string): Record<string, unknown> => {
      const nowMs = getNowMs();
      return {
        teardown_reason: teardownReason,
        teardown_trigger: teardownTrigger,
        ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
      };
    },
    [getNowMs, getNativeTailEvidenceSnapshot]
  );

  const resolvePendingNativeTailGrace = useCallback(
    (params: {
      resolution: 'timeout' | 'pointerdown_restart';
      stage: string;
      pointerId?: number;
    }) => {
      const pending = pendingNativeTailGraceRef.current;
      if (pending.timeoutId === null) {
        return false;
      }
      clearTimeout(pending.timeoutId);
      pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
      const nowMs = getNowMs();
      const tracePayload = buildNativeTeardownTracePayload(
        `tail_grace_${params.resolution}`,
        pending.trigger
      );
      logTabletTrace(
        params.resolution === 'timeout'
          ? 'frontend.ingress.native_tail_grace_timeout'
          : 'frontend.ingress.native_tail_grace_flush',
        {
          stage: params.stage,
          pointer_id: params.pointerId ?? pending.pointerId,
          trigger: pending.trigger,
          scheduled_stage: pending.stage,
          held_for_ms: Math.max(0, nowMs - pending.scheduledAtMs),
          ...tracePayload,
        }
      );
      if (params.resolution === 'timeout') {
        armStaleTailIsolation(`${params.stage}.tail_grace_timeout`);
      }
      teardownSessionWithFinish({
        stage: params.stage,
        pointerId: params.pointerId ?? pending.pointerId ?? undefined,
        teardownPayload: tracePayload,
        teardownUnifiedIngressStroke,
        endPointerSession,
        requestFinishCurrentStroke,
      });
      return true;
    },
    [
      armStaleTailIsolation,
      buildNativeTeardownTracePayload,
      endPointerSession,
      getNowMs,
      requestFinishCurrentStroke,
      teardownUnifiedIngressStroke,
    ]
  );

  const scheduleNativeTailGraceTeardown = useCallback(
    (params: {
      stage: string;
      pointerId?: number;
      trigger: NativeTailGraceTrigger;
      reason: string;
    }) => {
      cancelPendingNativeTailGrace('rearm');
      const nowMs = getNowMs();
      const deadlineAtMs = nowMs + NATIVE_TAIL_GRACE_WINDOW_MS;
      logTabletTrace('frontend.ingress.native_tail_grace_arm', {
        stage: params.stage,
        pointer_id: params.pointerId ?? activePointerIdRef.current,
        trigger: params.trigger,
        hold_reason: params.reason,
        ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
      });
      const timeoutId = setTimeout(() => {
        resolvePendingNativeTailGrace({
          resolution: 'timeout',
          stage: `${params.stage}.tail_grace_timeout`,
          pointerId: params.pointerId,
        });
      }, NATIVE_TAIL_GRACE_WINDOW_MS);
      pendingNativeTailGraceRef.current = {
        timeoutId,
        pointerId: params.pointerId ?? activePointerIdRef.current,
        stage: params.stage,
        trigger: params.trigger,
        scheduledAtMs: nowMs,
        deadlineAtMs,
      };
    },
    [
      cancelPendingNativeTailGrace,
      getNativeTailEvidenceSnapshot,
      getNowMs,
      resolvePendingNativeTailGrace,
    ]
  );

  const maybeHoldNativeTailTeardown = useCallback(
    (params: { trigger: NativeTailGraceTrigger; stage: string; pointerId?: number }): boolean => {
      const nowMs = getNowMs();
      const evidence = getNativeTailEvidenceSnapshot();
      const decision = shouldHoldNativeTailGrace(params.trigger, nowMs, evidence);
      const fallbackRecentNativeContact =
        params.trigger === 'dom_pointerup' &&
        evidence.lastNativeConsume !== null &&
        nowMs - evidence.lastNativeConsume.observedAtMs <= NATIVE_TAIL_GRACE_WINDOW_MS &&
        evidence.lastNativeConsume.phase !== 'up';
      if (!decision.hold && !fallbackRecentNativeContact) {
        return false;
      }
      scheduleNativeTailGraceTeardown({
        stage: params.stage,
        pointerId: params.pointerId,
        trigger: params.trigger,
        reason: decision.hold ? decision.reason : 'recent_native_contact_after_dom_pointerup',
      });
      return true;
    },
    [getNativeTailEvidenceSnapshot, getNowMs, scheduleNativeTailGraceTeardown]
  );

  const maybeCancelPendingNativeTailGraceFromNativeEvidence = useCallback(
    (input: {
      source: 'wintab' | 'macnative' | 'pointerevent';
      phase: 'down' | 'move' | 'up' | 'hover';
      pressure: number;
    }): boolean => {
      if (pendingNativeTailGraceRef.current.timeoutId === null) {
        return false;
      }
      if (input.source !== 'wintab' && input.source !== 'macnative') {
        return false;
      }
      if ((input.phase !== 'down' && input.phase !== 'move') || input.pressure <= 0) {
        return false;
      }
      return cancelPendingNativeTailGrace('native_continuation');
    },
    [cancelPendingNativeTailGrace]
  );

  const recordAcceptedNativeTailEvidence = useCallback(
    (input: {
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
    }): void => {
      noteAcceptedNativeEvidence(input);
      maybeCancelPendingNativeTailGraceFromNativeEvidence({
        source: input.source,
        phase: input.phase,
        pressure: input.pressure,
      });
    },
    [maybeCancelPendingNativeTailGraceFromNativeEvidence, noteAcceptedNativeEvidence]
  );

  const { discardBufferedNativePoints, resetNativeIngressState } = useNativeBufferControl({
    discardNativeRoutedPoints,
    resetUnifiedIngress: resetNativeSessionRouter,
  });

  const recoverFromNativeWaitStall = useCallback(
    (params: {
      reason: 'native_empty';
      nativeEvent: PointerEvent;
      mappedCanvas: { x: number; y: number };
      readCursorSeq: number;
      latestNativeSeq: number | null;
      waitStreak: number;
      missingStreak: number;
    }): boolean => {
      const nowMs = getNowMs();
      if (nowMs < nativeWaitRebaseCooldownUntilMsRef.current) {
        return false;
      }
      const cooldownUntilMs = nowMs + NATIVE_WAIT_REBASE_COOLDOWN_MS;
      nativeWaitRebaseCooldownUntilMsRef.current = cooldownUntilMs;

      usingRawInput.current = false;
      nativeMissingInputStreakRef.current = 0;
      nativeWaitInputStreakRef.current = 0;

      teardownUnifiedIngressStroke(`pointermove.${params.reason}.rebase`);
      const dropped = discardBufferedNativePoints(`pointermove.${params.reason}.rebase_discard`);
      resetNativeIngressState();
      endPointerSession(params.nativeEvent.pointerId);
      // endPointerSession resets native wait counters; restore cooldown to prevent rebase storms.
      nativeWaitRebaseCooldownUntilMsRef.current = cooldownUntilMs;
      void requestFinishCurrentStroke();

      logTabletTrace('frontend.pointermove.native_wait_rebase', {
        reason: params.reason,
        pointer_id: params.nativeEvent.pointerId,
        mapped_canvas_x: params.mappedCanvas.x,
        mapped_canvas_y: params.mappedCanvas.y,
        read_cursor_seq: params.readCursorSeq,
        latest_native_seq: params.latestNativeSeq,
        wait_streak: params.waitStreak,
        missing_streak: params.missingStreak,
        dropped_raw_points: dropped.rawPoints.length,
        dropped_read_cursor_seq: dropped.cursor.seq,
        dropped_buffer_epoch: dropped.bufferEpoch,
        cooldown_ms: NATIVE_WAIT_REBASE_COOLDOWN_MS,
      });
      return true;
    },
    [
      getNowMs,
      usingRawInput,
      teardownUnifiedIngressStroke,
      discardBufferedNativePoints,
      resetNativeIngressState,
      endPointerSession,
      requestFinishCurrentStroke,
    ]
  );

  const enterFocusIsolation = useCallback(
    (reason: string) => {
      focusIsolationRef.current = true;

      if (isPanningRef.current) {
        setIsPanning(false);
        panStartRef.current = null;
      }

      if (isZoomingRef.current) {
        isZoomingRef.current = false;
        zoomStartRef.current = null;
      }

      usingRawInput.current = false;
      resetNativeWaitRecoveryState();
      teardownUnifiedIngressStroke(`focus_isolation.${reason}`);
      const dropped = discardBufferedNativePoints('focus_isolation.discard');
      resetNativeIngressState();
      endPointerSession();
      void requestFinishCurrentStroke();

      logTabletTrace('frontend.focus_isolation.enter', {
        reason,
        dropped_raw_points: dropped.rawPoints.length,
        read_cursor_seq: dropped.cursor.seq,
        buffer_epoch: dropped.bufferEpoch,
      });
    },
    [
      setIsPanning,
      panStartRef,
      isZoomingRef,
      zoomStartRef,
      usingRawInput,
      teardownUnifiedIngressStroke,
      discardBufferedNativePoints,
      resetNativeIngressState,
      endPointerSession,
      requestFinishCurrentStroke,
      resetNativeWaitRecoveryState,
    ]
  );

  const leaveFocusIsolation = useCallback(
    (nativeEvent: PointerEvent): boolean => {
      if (!focusIsolationRef.current) {
        return true;
      }
      if (!nativeEvent.isTrusted) {
        logTabletTrace('frontend.focus_isolation.block_untrusted_pointerdown', {
          pointer_id: nativeEvent.pointerId,
          client_x: nativeEvent.clientX,
          client_y: nativeEvent.clientY,
          event_type: nativeEvent.type,
        });
        return false;
      }

      focusIsolationRef.current = false;
      resetNativeIngressState();
      logTabletTrace('frontend.focus_isolation.exit', {
        pointer_id: nativeEvent.pointerId,
        client_x: nativeEvent.clientX,
        client_y: nativeEvent.clientY,
      });
      return true;
    },
    [resetNativeIngressState]
  );

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;

    const registerWindowMoveIsolation = async () => {
      try {
        const appWindow = getCurrentWindow();
        const teardown = await appWindow.onMoved(() => {
          if (focusIsolationRef.current) {
            return;
          }
          enterFocusIsolation('window_moved');
        });

        if (disposed) {
          teardown();
          return;
        }

        unlisten = teardown;
      } catch (error) {
        console.warn('[Pointer] Failed to register window move isolation', error);
      }
    };

    void registerWindowMoveIsolation();

    return () => {
      disposed = true;
      if (unlisten) {
        unlisten();
      }
    };
  }, [enterFocusIsolation]);

  const readColorAt = useCallback(
    async (canvasX: number, canvasY: number): Promise<string | null> => {
      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) return null;

      if (useGpuDisplay && sampleGpuPixelColor) {
        const gpuHex = await sampleGpuPixelColor(x, y);
        if (gpuHex) {
          return gpuHex;
        }
      }

      const compositeCanvas = layerRendererRef.current?.composite();
      const fallbackCanvas = canvasRef.current;
      const sourceCanvas = compositeCanvas ?? fallbackCanvas;
      const ctx = sourceCanvas?.getContext('2d', { willReadFrequently: true });
      if (!sourceCanvas || !ctx) return null;

      const pixel = ctx.getImageData(x, y, 1, 1).data;
      const alpha = pixel[3] ?? 0;
      if (alpha <= 0) return null;
      const r = pixel[0] ?? 0;
      const g = pixel[1] ?? 0;
      const b = pixel[2] ?? 0;

      return `#${r.toString(16).padStart(2, '0')}${g
        .toString(16)
        .padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
    },
    [width, height, useGpuDisplay, sampleGpuPixelColor, layerRendererRef, canvasRef]
  );

  const startEyedropperSession = useCallback(
    (pointerId: number, isTrusted: boolean): void => {
      beginPointerSession(pointerId, isTrusted);
      const token = eyedropperSessionRef.current.token + 1;
      eyedropperSessionRef.current = {
        active: true,
        pointerId,
        token,
      };
      resetEyedropperSamplingState();
    },
    [beginPointerSession, resetEyedropperSamplingState]
  );

  const commitEyedropperSample = useCallback(
    async (canvasX: number, canvasY: number, pointerId: number, token: number): Promise<void> => {
      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) {
        return;
      }

      const lastPixel = eyedropperLastPixelRef.current;
      if (lastPixel && lastPixel.x === x && lastPixel.y === y) {
        return;
      }

      const color = await readColorAt(x, y);
      const session = eyedropperSessionRef.current;
      if (!session.active || session.token !== token || session.pointerId !== pointerId) {
        return;
      }

      eyedropperLastPixelRef.current = { x, y };
      if (!color) {
        return;
      }
      setBrushColor(color);
    },
    [height, readColorAt, setBrushColor, width]
  );

  const sampleLatestEyedropperPoint = useCallback(async (): Promise<void> => {
    if (eyedropperSamplingInFlightRef.current) {
      return;
    }
    const session = eyedropperSessionRef.current;
    if (!session.active || session.pointerId === null) {
      return;
    }
    const latestPoint = eyedropperLatestPointRef.current;
    if (!latestPoint || latestPoint.pointerId !== session.pointerId) {
      return;
    }

    eyedropperSamplingInFlightRef.current = true;
    eyedropperLatestPointRef.current = null;
    const token = session.token;
    const pointerId = latestPoint.pointerId;

    try {
      await commitEyedropperSample(latestPoint.x, latestPoint.y, pointerId, token);
    } finally {
      eyedropperSamplingInFlightRef.current = false;
    }

    const nextSession = eyedropperSessionRef.current;
    if (!nextSession.active || nextSession.token !== token || nextSession.pointerId !== pointerId) {
      return;
    }
    if (!eyedropperLatestPointRef.current || eyedropperRafRef.current !== null) {
      return;
    }

    eyedropperRafRef.current = requestAnimationFrame(() => {
      eyedropperRafRef.current = null;
      void sampleLatestEyedropperPoint();
    });
  }, [commitEyedropperSample]);

  const scheduleEyedropperSampling = useCallback(() => {
    if (eyedropperRafRef.current !== null) {
      return;
    }
    eyedropperRafRef.current = requestAnimationFrame(() => {
      eyedropperRafRef.current = null;
      void sampleLatestEyedropperPoint();
    });
  }, [sampleLatestEyedropperPoint]);

  const queueEyedropperSample = useCallback(
    (pointerId: number, canvasX: number, canvasY: number, mode: 'immediate' | 'raf' = 'raf') => {
      const session = eyedropperSessionRef.current;
      if (!session.active || session.pointerId !== pointerId) {
        return;
      }
      eyedropperLatestPointRef.current = {
        x: canvasX,
        y: canvasY,
        pointerId,
      };
      if (mode === 'immediate') {
        void sampleLatestEyedropperPoint();
        return;
      }
      scheduleEyedropperSampling();
    },
    [sampleLatestEyedropperPoint, scheduleEyedropperSampling]
  );

  useEffect(() => {
    if (currentTool === 'eyedropper') {
      return;
    }
    const activeEyedropperSession = eyedropperSessionRef.current;
    if (!activeEyedropperSession.active) {
      return;
    }
    invalidateEyedropperSession(activeEyedropperSession.pointerId ?? undefined);
  }, [currentTool, invalidateEyedropperSession]);

  useEffect(() => {
    return () => {
      invalidateEyedropperSession();
    };
  }, [invalidateEyedropperSession]);

  const resolveClassicLineEndPressure = useCallback(
    (
      preferredEndPressure: number | undefined,
      tabletStateSnapshot: ReturnType<typeof useTabletStore.getState>,
      startPressure: number
    ): number => {
      if (typeof preferredEndPressure === 'number' && Number.isFinite(preferredEndPressure)) {
        return clampUnitPressure(preferredEndPressure, startPressure);
      }
      const currentTipPressure = tabletStateSnapshot.currentPoint?.pressure;
      if (typeof currentTipPressure === 'number' && Number.isFinite(currentTipPressure)) {
        return clampUnitPressure(currentTipPressure, startPressure);
      }
      return clampUnitPressure(startPressure, startPressure);
    },
    []
  );

  const hasClassicGestureExceededAxisLockThreshold = useCallback(
    (gesture: ClassicGestureState, x: number, y: number): boolean => {
      const dx = x - gesture.down.x;
      const dy = y - gesture.down.y;
      const { axisLock } = getClassicThresholdsCanvasPx();
      const distSq = dx * dx + dy * dy;
      return distSq >= axisLock * axisLock;
    },
    [getClassicThresholdsCanvasPx]
  );

  const isClassicShiftConstraintActive = useCallback(
    (pointerId: number): boolean => {
      if (lineMode !== 'classic') {
        return false;
      }
      const gesture = classicGestureRef.current;
      if (!gesture || gesture.pointerId !== pointerId || !gesture.constraintActive) {
        return false;
      }
      return true;
    },
    [lineMode]
  );

  const resolveClassicGesturePoint = useCallback(
    (pointerId: number, x: number, y: number): { x: number; y: number } => {
      if (!isClassicShiftConstraintActive(pointerId)) {
        return { x, y };
      }
      const gesture = classicGestureRef.current;
      if (!gesture || gesture.pointerId !== pointerId) {
        return { x, y };
      }

      const previousMoved = gesture.moved;
      const previousAxis = gesture.axis;
      const dx = x - gesture.down.x;
      const dy = y - gesture.down.y;
      if (hasClassicGestureExceededAxisLockThreshold(gesture, x, y)) {
        gesture.moved = true;
      }
      if (!previousMoved && gesture.moved) {
        logClassicShiftDiag(
          'move.threshold_crossed',
          {
            pointer_id: pointerId,
            input_x: x,
            input_y: y,
            dx,
            dy,
          },
          gesture
        );
      }

      if (gesture.axis === null && gesture.moved) {
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        gesture.axis = absDx >= absDy ? 'horizontal' : 'vertical';
      }
      if (previousAxis === null && gesture.axis !== null) {
        logClassicShiftDiag(
          'move.axis_selected',
          {
            pointer_id: pointerId,
            input_x: x,
            input_y: y,
            dx,
            dy,
          },
          gesture
        );
      }

      if (gesture.axis === 'horizontal') {
        return { x, y: gesture.down.y };
      }
      if (gesture.axis === 'vertical') {
        return { x: gesture.down.x, y };
      }
      return { x, y };
    },
    [hasClassicGestureExceededAxisLockThreshold, isClassicShiftConstraintActive]
  );

  const shouldSkipClassicGesturePoint = useCallback(
    (pointerId: number): boolean => {
      if (!isClassicShiftConstraintActive(pointerId)) {
        return false;
      }
      const gesture = classicGestureRef.current;
      if (!gesture || gesture.pointerId !== pointerId) {
        return false;
      }
      const shouldSkipPoint = !gesture.moved;
      if (shouldSkipPoint) {
        logClassicShiftDiag(
          'move.skip_until_drag_threshold',
          {
            pointer_id: pointerId,
          },
          gesture
        );
      }
      return shouldSkipPoint;
    },
    [isClassicShiftConstraintActive]
  );

  const processPointerMoveNative = useCallback(
    (nativeEvent: PointerEvent) => {
      if (useUiInteractionStore.getState().isCanvasInputLocked && !isDrawingRef.current) {
        return;
      }
      if (focusIsolationRef.current) {
        return;
      }
      const activePointerId = activePointerIdRef.current;
      if (activePointerId !== null && nativeEvent.pointerId !== activePointerId) {
        return;
      }
      const hasKnownDomStrokeSession = activePointerId !== null || isDrawingRef.current;
      if (hasKnownDomStrokeSession) {
        markDomPointerActivity();
      }

      if (hasKnownDomStrokeSession) {
        logTabletTrace('frontend.pointermove.dom', {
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
        });
      }

      const sampledEvents = nativeEvent.getCoalescedEvents?.();
      const coalescedEvents =
        sampledEvents && sampledEvents.length > 0 ? sampledEvents : [nativeEvent];

      if (isPanningRef.current && panStartRef.current) {
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const deltaX = lastEvent.clientX - panStartRef.current.x;
        const deltaY = lastEvent.clientY - panStartRef.current.y;
        pan(deltaX, deltaY);
        panStartRef.current = { x: lastEvent.clientX, y: lastEvent.clientY };
        return;
      }

      if (isZoomingRef.current && zoomStartRef.current) {
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const deltaX = lastEvent.clientX - zoomStartRef.current.x;
        const zoomFactor = 1 + deltaX * 0.01;
        const newScale = zoomStartRef.current.startScale * zoomFactor;

        const container = containerRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          const initialClickX = zoomStartRef.current.x - rect.left;
          const initialClickY = zoomStartRef.current.y - rect.top;
          setScale(newScale, initialClickX, initialClickY);
        }
        return;
      }

      if (isSelectionToolActive) {
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const canvas = canvasRef.current;
        if (canvas) {
          const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(canvas, lastEvent);
          handleSelectionPointerMove(canvasX, canvasY, lastEvent);
        }
        return;
      }

      if (currentTool === 'move') {
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const canvas = canvasRef.current;
        if (canvas) {
          const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(canvas, lastEvent);
          if (handleMovePointerMove(canvasX, canvasY, lastEvent)) {
            return;
          }
        }
        return;
      }

      if (currentTool === 'gradient') {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(canvas, lastEvent);
        handleGradientPointerMove?.(canvasX, canvasY, lastEvent);
        return;
      }

      if (currentTool === 'transform') {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
        const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(canvas, lastEvent);
        handleTransformPointerMove?.(canvasX, canvasY, lastEvent);
        return;
      }

      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const lastEvent = coalescedEvents[coalescedEvents.length - 1] ?? nativeEvent;
      const mappedHoverPoint = pointerEventToCanvasPoint(canvas, lastEvent, rect);
      if (activePointerId !== null || isDrawingRef.current) {
        logTabletTrace('frontend.pointermove.dom_canvas', {
          pointer_id: nativeEvent.pointerId,
          active_pointer_id: activePointerId,
          mapped_canvas_x: mappedHoverPoint.x,
          mapped_canvas_y: mappedHoverPoint.y,
          pressure: lastEvent.pressure,
          buttons: lastEvent.buttons,
          pointer_type: lastEvent.pointerType,
        });
      }
      updateShiftLineCursor(mappedHoverPoint.x, mappedHoverPoint.y);

      if (currentTool === 'eyedropper') {
        const eyedropperSession = eyedropperSessionRef.current;
        if (!eyedropperSession.active || eyedropperSession.pointerId !== nativeEvent.pointerId) {
          return;
        }
        const hasPointerContact =
          (typeof lastEvent.pressure === 'number' && lastEvent.pressure > 0) ||
          lastEvent.buttons !== 0;
        if (!hasPointerContact) {
          return;
        }
        queueEyedropperSample(nativeEvent.pointerId, mappedHoverPoint.x, mappedHoverPoint.y);
        return;
      }

      if (!isDrawingRef.current) return;
      if (!isStrokeTool(currentTool)) return;
      if (usingRawInput.current) return;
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
          // latest_native_seq == read_cursor_seq is a valid steady state between packets.
          // Rebase here can split an in-progress stroke, so keep observing only.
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
            nativeWaitInputStreakRef.current >= NATIVE_WAIT_REBASE_STREAK_THRESHOLD &&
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
          xPx: number;
          yPx: number;
          mappedX: number;
          mappedY: number;
        } | null = null;
        let lastNativeConsumed: {
          seq: number;
          strokeId: number;
          phase: string;
          xPx: number;
          yPx: number;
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
            xPx: normalized.xPx,
            yPx: normalized.yPx,
            mappedX: constrainedMapped.x,
            mappedY: constrainedMapped.y,
          };
          if (!firstNativeConsumed) {
            firstNativeConsumed = consumed;
          }
          lastNativeConsumed = consumed;

          const state = strokeStateRef.current;
          if (state === 'starting') {
            pendingPointsRef.current.push(queuedPoint);
            window.__strokeDiagnostics?.onPointBuffered();
          } else if (state === 'active') {
            inputQueueRef.current.push(queuedPoint);
            window.__strokeDiagnostics?.onPointBuffered();
          }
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
        const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(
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

        const state = strokeStateRef.current;
        if (state === 'starting') {
          pendingPointsRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        } else if (state === 'active') {
          inputQueueRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        }
      }
    },
    [
      markDomPointerActivity,
      panStartRef,
      pan,
      isZoomingRef,
      zoomStartRef,
      containerRef,
      setScale,
      isSelectionToolActive,
      canvasRef,
      handleSelectionPointerMove,
      currentTool,
      handleMovePointerMove,
      handleGradientPointerMove,
      handleTransformPointerMove,
      updateShiftLineCursor,
      isClassicShiftConstraintActive,
      resolveClassicGesturePoint,
      shouldSkipClassicGesturePoint,
      queueEyedropperSample,
      isDrawingRef,
      usingRawInput,
      lastInputPosRef,
      getIngressCursorSnapshot,
      consumeNativeRoutedPoints,
      routePointerIngressPoints,
      pointIndexRef,
      latencyProfilerRef,
      strokeStateRef,
      pendingPointsRef,
      inputQueueRef,
      finalizeQueuedPoint,
      getDecisionLabels,
      recordSessionDrop,
      recoverFromNativeWaitStall,
      resetNativeWaitRecoveryState,
    ]
  );

  const handleRawPointerIngressEvents = useCallback(
    (events: PointerEvent[]) => {
      if (focusIsolationRef.current) {
        return;
      }
      if (!isStrokeTool(currentTool)) {
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas || events.length <= 0) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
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
        const mapped = pointerEventToCanvasPoint(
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

        const strokeState = strokeStateRef.current;
        if (strokeState === 'starting') {
          pendingPointsRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        } else if (strokeState === 'active' || strokeState === 'finishing') {
          inputQueueRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        }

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
    },
    [
      currentTool,
      canvasRef,
      routePointerIngressPoints,
      isClassicShiftConstraintActive,
      resolveClassicGesturePoint,
      shouldSkipClassicGesturePoint,
      pointIndexRef,
      latencyProfilerRef,
      strokeStateRef,
      pendingPointsRef,
      inputQueueRef,
      lastInputPosRef,
      finalizeQueuedPoint,
    ]
  );

  const bootstrapNativeStrokeFromIngress = useCallback(
    (
      nativePoint: {
        pointer_id: number;
        stroke_id: number;
        seq: number;
      },
      normalized: ReturnType<typeof parseNativeTabletSample>,
      mapped: { x: number; y: number },
      options: {
        stage: 'native_pump' | 'native_tick';
        tabletStateSnapshot?: ReturnType<typeof useTabletStore.getState>;
        domInactiveMs?: number;
      }
    ): boolean => {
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
      setNativeFallbackSession(
        options.stage === 'native_tick' ? 'native_tick' : 'native_pump_debug'
      );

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
        pendingPointsRef.current = [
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
          .filter((point): point is QueuedPoint => point !== null);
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
        pendingPointsRef.current = [
          {
            x: constrainedDown.x,
            y: constrainedDown.y,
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
          },
        ]
          .map(finalizeQueuedPoint)
          .filter((point): point is QueuedPoint => point !== null);
      }
      if (pendingPointsRef.current.length > 0) {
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
      for (let i = 0; i < pendingPointsRef.current.length; i += 1) {
        window.__strokeDiagnostics?.onPointBuffered();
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
        await captureBeforeImage();
        await initializeBrushStroke();
      });
      return true;
    },
    [
      activeLayerId,
      layers,
      lineMode,
      constrainShiftLinePoint,
      getShiftLineAnchor,
      lockShiftLine,
      lastInputPosRef,
      beginPointerSession,
      usingRawInput,
      onBeforeCanvasMutation,
      isDrawingRef,
      strokeStateRef,
      pendingEndRef,
      currentStrokeDownRef,
      pendingPointsRef,
      pointIndexRef,
      runStrokeBootstrap,
      captureBeforeImage,
      initializeBrushStroke,
      resolveClassicLineEndPressure,
      finalizeQueuedPoint,
      getDecisionLabels,
      recordAcceptedNativeTailEvidence,
      setNativeFallbackSession,
    ]
  );

  useEffect(() => {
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
    const unsubscribe = subscribeStore((state) => {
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

      let nativeTickConsumedCount = 0;
      for (const nativePoint of nativeBatch.events) {
        const normalized = parseNativeTabletSample(nativePoint);
        if (normalized.phase === 'hover') continue;
        nativeTickConsumedCount += 1;

        const mapped = mapNativeWindowPxToCanvasPoint(
          canvas,
          rect,
          normalized.xPx,
          normalized.yPx,
          normalized.source
        );
        if (!isDrawingRef.current) {
          const started = bootstrapNativeStrokeFromIngress(nativePoint, normalized, mapped, {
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

        const strokeState = strokeStateRef.current;
        if (strokeState === 'starting') {
          pendingPointsRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        } else if (strokeState === 'active' || strokeState === 'finishing') {
          inputQueueRef.current.push(queuedPoint);
          window.__strokeDiagnostics?.onPointBuffered();
        }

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
            lineModeRef.current === 'classic' ? classicGestureRef.current : null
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
      recordNativePrimaryConsume('native_tick', nativeTickConsumedCount);
    });

    return () => unsubscribe();
  }, [
    buildNativeTeardownTracePayload,
    canvasRef,
    armStaleTailIsolation,
    cancelPendingNativeTailGrace,
    currentTool,
    getIngressGateState,
    consumeNativeRoutedPoints,
    discardBufferedNativePoints,
    isDrawingRef,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    pointIndexRef,
    latencyProfilerRef,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    bootstrapNativeStrokeFromIngress,
    lastInputPosRef,
    recordAcceptedNativeTailEvidence,
    maybeHoldNativeTailTeardown,
    usingRawInput,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    finalizeQueuedPoint,
    recordNativePrimaryConsume,
    resetNativeWaitRecoveryState,
  ]);

  const processPointerUpNative = useCallback(
    (nativeEvent: PointerEvent) => {
      const completionPrefix =
        nativeEvent.type === 'pointercancel'
          ? 'pointercancel'
          : nativeEvent.type === 'lostpointercapture'
            ? 'lostpointercapture'
            : 'pointerup';
      if (useUiInteractionStore.getState().isCanvasInputLocked && !isDrawingRef.current) {
        return;
      }
      if (focusIsolationRef.current) {
        usingRawInput.current = false;
        resetNativeWaitRecoveryState();
        teardownUnifiedIngressStroke(`${completionPrefix}.focus_isolation`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }
      markDomPointerActivity();
      const activePointerId = activePointerIdRef.current;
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

      const withCanvasPoint = (handler: (canvasX: number, canvasY: number) => void): void => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const { x: canvasX, y: canvasY } = pointerEventToCanvasPoint(canvas, nativeEvent);
        handler(canvasX, canvasY);
      };

      if (isPanningRef.current) {
        setIsPanning(false);
        panStartRef.current = null;
        teardownUnifiedIngressStroke(`${completionPrefix}.pan_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (isZoomingRef.current) {
        isZoomingRef.current = false;
        zoomStartRef.current = null;
        teardownUnifiedIngressStroke(`${completionPrefix}.zoom_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (isSelectionToolActive) {
        withCanvasPoint((canvasX, canvasY) => handleSelectionPointerUp(canvasX, canvasY));
        teardownUnifiedIngressStroke(`${completionPrefix}.selection_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (currentTool === 'move') {
        withCanvasPoint((canvasX, canvasY) => handleMovePointerUp(canvasX, canvasY, nativeEvent));
        teardownUnifiedIngressStroke(`${completionPrefix}.move_tool_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (currentTool === 'gradient') {
        withCanvasPoint((canvasX, canvasY) =>
          handleGradientPointerUp?.(canvasX, canvasY, nativeEvent)
        );
        teardownUnifiedIngressStroke(`${completionPrefix}.gradient_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (currentTool === 'transform') {
        withCanvasPoint((canvasX, canvasY) =>
          handleTransformPointerUp?.(canvasX, canvasY, nativeEvent)
        );
        teardownUnifiedIngressStroke(`${completionPrefix}.transform_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (currentTool === 'eyedropper') {
        teardownUnifiedIngressStroke(`${completionPrefix}.eyedropper_end`);
        endPointerSession(nativeEvent.pointerId);
        return;
      }

      if (isStrokeTool(currentTool) && isDrawingRef.current) {
        const canvas = canvasRef.current;
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          const pointerUpCanvas = pointerEventToCanvasPoint(canvas, nativeEvent, rect);
          const tabletState = useTabletStore.getState();
          const isNativeBackendActive = isNativeTabletStreamingState(tabletState);
          const shouldUseNativeBackend = isNativeBackendActive && nativeEvent.isTrusted;
          let queuedTailPoints: QueuedPoint[] = [];
          let nativeBatchHasExplicitUp = false;
          if (shouldUseNativeBackend) {
            const nativeBatch = consumeNativeRoutedPoints('pointerup');
            const resolvedNativePoints = nativeBatch.events;
            for (const nativePoint of resolvedNativePoints) {
              const normalized = parseNativeTabletSample(nativePoint);
              if (normalized.phase === 'hover') continue;
              if (normalized.phase === 'up') {
                nativeBatchHasExplicitUp = true;
              }
              const mapped = mapNativeWindowPxToCanvasPoint(
                canvas,
                rect,
                normalized.xPx,
                normalized.yPx,
                normalized.source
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
          } else {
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
              if (queuedPoint) {
                queuedTailPoints.push(queuedPoint);
              }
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
            } else {
              const routedSample = parseNativeTabletSample(routedEvent);
              const mapped = pointerEventToCanvasPoint(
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
              if (queuedPoint) {
                queuedTailPoints.push(queuedPoint);
              }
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
            }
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
            return;
          }

          let classicPointerUpCanvas = pointerUpCanvas;
          if (queuedTailPoints.length > 0) {
            const tailPoint = queuedTailPoints[queuedTailPoints.length - 1]!;
            classicPointerUpCanvas = { x: tailPoint.x, y: tailPoint.y };
          }

          const classicGesture = lineMode === 'classic' ? classicGestureRef.current : null;
          if (classicGesture && classicGesture.pointerId === nativeEvent.pointerId) {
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
                queued_tail_points_before: queuedTailPoints.length,
                moved_before_pointerup: movedBeforePointerUp,
                moved_after_pointerup: classicGesture.moved,
              },
              classicGesture
            );
            if (classicGesture.moved) {
              queuedTailPoints = queuedTailPoints.map((point) => {
                const constrained = resolveClassicGesturePoint(
                  nativeEvent.pointerId,
                  point.x,
                  point.y
                );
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
                  queued_tail_points_after: queuedTailPoints.length,
                },
                classicGesture
              );
            } else if (classicGesture.anchor !== null) {
              queuedTailPoints = [];
              logClassicShiftDiag(
                'pointerup.classic_click_tail_dropped',
                {
                  pointer_id: nativeEvent.pointerId,
                  queued_tail_points_after: queuedTailPoints.length,
                },
                classicGesture
              );
            } else {
              logClassicShiftDiag(
                'pointerup.classic_no_drag',
                {
                  pointer_id: nativeEvent.pointerId,
                  queued_tail_points_after: queuedTailPoints.length,
                },
                classicGesture
              );
            }
          }

          const state = strokeStateRef.current;
          if (state === 'starting') {
            pendingPointsRef.current.push(...queuedTailPoints);
            for (let i = 0; i < queuedTailPoints.length; i += 1) {
              window.__strokeDiagnostics?.onPointBuffered();
            }
          } else if (state === 'active' || state === 'finishing') {
            inputQueueRef.current.push(...queuedTailPoints);
            for (let i = 0; i < queuedTailPoints.length; i += 1) {
              window.__strokeDiagnostics?.onPointBuffered();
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
    },
    [
      buildNativeTeardownTracePayload,
      cancelPendingNativeTailGrace,
      getNativeTailEvidenceSnapshot,
      getNowMs,
      markDomPointerActivity,
      maybeHoldNativeTailTeardown,
      recordAcceptedNativeTailEvidence,
      setIsPanning,
      panStartRef,
      isZoomingRef,
      zoomStartRef,
      isSelectionToolActive,
      canvasRef,
      handleSelectionPointerUp,
      currentTool,
      handleMovePointerUp,
      handleGradientPointerUp,
      handleTransformPointerUp,
      lineMode,
      usingRawInput,
      requestFinishCurrentStroke,
      teardownUnifiedIngressStroke,
      endPointerSession,
      resetNativeWaitRecoveryState,
      isDrawingRef,
      strokeStateRef,
      pendingPointsRef,
      inputQueueRef,
      pointIndexRef,
      latencyProfilerRef,
      resolveClassicGesturePoint,
      hasClassicGestureExceededAxisLockThreshold,
      consumeNativeRoutedPoints,
      routePointerIngressPoints,
      finalizeQueuedPoint,
    ]
  );

  const resetPointerSessionOnBlur = useCallback(() => {
    enterFocusIsolation('window_blur');
  }, [enterFocusIsolation]);

  useEffect(() => {
    return () => {
      cancelPendingNativeTailGrace('hook_unmount');
    };
  }, [cancelPendingNativeTailGrace]);

  useEffect(() => {
    const shouldHandleWindowFallbackEvent = (event: PointerEvent): boolean => {
      const activePointerId = activePointerIdRef.current;
      if (activePointerId === null || event.pointerId !== activePointerId) return false;
      if (isEventInsideContainer(containerRef.current, event)) return false;
      return true;
    };

    const handleWindowPointerMove = (event: PointerEvent): void => {
      if (!shouldHandleWindowFallbackEvent(event)) return;
      processPointerMoveNative(event);
    };

    const handleWindowPointerUp = (event: PointerEvent): void => {
      if (!shouldHandleWindowFallbackEvent(event)) return;
      processPointerUpNative(event);
    };

    const handleWindowPointerCancel = (event: PointerEvent): void => {
      if (!shouldHandleWindowFallbackEvent(event)) return;
      processPointerUpNative(event);
    };
    const handleWindowLostPointerCapture = (event: PointerEvent): void => {
      if (!shouldHandleWindowFallbackEvent(event)) return;
      processPointerUpNative(event);
    };

    window.addEventListener('pointermove', handleWindowPointerMove, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerup', handleWindowPointerUp, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointercancel', handleWindowPointerCancel, {
      capture: true,
      passive: true,
    });
    window.addEventListener('lostpointercapture', handleWindowLostPointerCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('blur', resetPointerSessionOnBlur);

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
      window.removeEventListener('pointerup', handleWindowPointerUp, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerCancel, { capture: true });
      window.removeEventListener('lostpointercapture', handleWindowLostPointerCapture, {
        capture: true,
      });
      window.removeEventListener('blur', resetPointerSessionOnBlur);
    };
  }, [containerRef, processPointerMoveNative, processPointerUpNative, resetPointerSessionOnBlur]);

  useEffect(() => {
    const isInsideCanvasContainer = (target: EventTarget | null): boolean => {
      const container = containerRef.current;
      if (!container) return false;
      return target instanceof Node ? container.contains(target) : false;
    };

    const acquireNonCanvasLock = (pointerId: number): void => {
      if (nonCanvasPointerIdsRef.current.has(pointerId)) return;
      nonCanvasPointerIdsRef.current.add(pointerId);
      useUiInteractionStore.getState().acquireCanvasInputLock();
    };

    const releaseNonCanvasLock = (pointerId: number): void => {
      if (!nonCanvasPointerIdsRef.current.delete(pointerId)) return;
      useUiInteractionStore.getState().releaseCanvasInputLock();
    };

    const releaseAllNonCanvasLocks = (): void => {
      const lockCount = nonCanvasPointerIdsRef.current.size;
      if (lockCount <= 0) return;
      nonCanvasPointerIdsRef.current.clear();
      const store = useUiInteractionStore.getState();
      for (let i = 0; i < lockCount; i += 1) {
        store.releaseCanvasInputLock();
      }
    };

    const handleGlobalPointerDownCapture = (event: PointerEvent): void => {
      if (isInsideCanvasContainer(event.target)) return;
      acquireNonCanvasLock(event.pointerId);
      markDomPointerActivity();
      discardBufferedNativePoints('global.pointerdown.discard');
    };

    const handleGlobalPointerEndCapture = (event: PointerEvent): void => {
      releaseNonCanvasLock(event.pointerId);
      markDomPointerActivity();
      discardBufferedNativePoints('global.pointerend.discard');
    };

    const handleWindowBlur = (): void => {
      releaseAllNonCanvasLocks();
      markDomPointerActivity();
      discardBufferedNativePoints('global.blur.discard');
    };

    window.addEventListener('pointerdown', handleGlobalPointerDownCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerup', handleGlobalPointerEndCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointercancel', handleGlobalPointerEndCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('pointerdown', handleGlobalPointerDownCapture, {
        capture: true,
      });
      window.removeEventListener('pointerup', handleGlobalPointerEndCapture, {
        capture: true,
      });
      window.removeEventListener('pointercancel', handleGlobalPointerEndCapture, {
        capture: true,
      });
      window.removeEventListener('blur', handleWindowBlur);
      releaseAllNonCanvasLocks();
    };
  }, [containerRef, markDomPointerActivity, discardBufferedNativePoints]);

  const processPointerDownNative = useCallback(
    async (pe: PointerEvent) => {
      markDomPointerActivity();
      if (useUiInteractionStore.getState().isCanvasInputLocked) {
        logTabletTrace('frontend.pointerdown.blocked_input_lock', {
          pointer_id: pe.pointerId,
          client_x: pe.clientX,
          client_y: pe.clientY,
          is_trusted: pe.isTrusted,
          stroke_state: strokeStateRef.current,
          is_drawing: isDrawingRef.current,
        });
        return;
      }
      if (!leaveFocusIsolation(pe)) {
        return;
      }
      resetNativeWaitRecoveryState();
      const wantsStrokeInput = isStrokeTool(currentTool);
      if (wantsStrokeInput && pendingNativeTailGraceRef.current.timeoutId !== null) {
        resolvePendingNativeTailGrace({
          resolution: 'pointerdown_restart',
          stage: 'pointerdown.restart_previous_tail_grace',
          pointerId: pe.pointerId,
        });
      }
      const tabletStateSnapshot = useTabletStore.getState();
      const currentBackendSessionKey = normalizeBackendSessionKey(
        resolveStreamingBackendName(tabletStateSnapshot.activeBackend, tabletStateSnapshot.backend)
      );
      const activeSessionBackend = activeSessionBackendRef.current;
      const sameBackendDuplicateSession =
        activeSessionBackend !== null && activeSessionBackend === currentBackendSessionKey;
      const duplicatePointerDownAgeMs = getNowMs() - lastTrustedPointerDownAtMsRef.current;
      const isActiveDuplicatePointerDown =
        wantsStrokeInput &&
        pe.isTrusted &&
        isDrawingRef.current &&
        activePointerIdRef.current === pe.pointerId &&
        isNativeTabletStreamingState(tabletStateSnapshot);
      const shouldAdoptLateTrustedPointerDown =
        isActiveDuplicatePointerDown &&
        sameBackendDuplicateSession &&
        sessionStartedWithoutTrustedDownRef.current;
      const shouldIgnoreDuplicatePointerDown =
        sameBackendDuplicateSession &&
        duplicatePointerDownAgeMs <= DUPLICATE_POINTERDOWN_IGNORE_WINDOW_MS;
      if (isActiveDuplicatePointerDown) {
        if (shouldAdoptLateTrustedPointerDown) {
          logTabletTrace('frontend.pointerdown.duplicate_adopted', {
            pointer_id: pe.pointerId,
            stroke_state: strokeStateRef.current,
            duplicate_age_ms: duplicatePointerDownAgeMs,
            duplicate_ignore_window_ms: DUPLICATE_POINTERDOWN_IGNORE_WINDOW_MS,
            session_backend: activeSessionBackend,
            current_backend: currentBackendSessionKey,
          });
          beginPointerSession(pe.pointerId, true);
          return;
        }
        if (shouldIgnoreDuplicatePointerDown) {
          logTabletTrace('frontend.pointerdown.duplicate_ignored', {
            pointer_id: pe.pointerId,
            stroke_state: strokeStateRef.current,
            duplicate_age_ms: duplicatePointerDownAgeMs,
            duplicate_ignore_window_ms: DUPLICATE_POINTERDOWN_IGNORE_WINDOW_MS,
            session_backend: activeSessionBackend,
            current_backend: currentBackendSessionKey,
            session_started_without_trusted_down: sessionStartedWithoutTrustedDownRef.current,
          });
          return;
        }
        logTabletTrace('frontend.pointerdown.duplicate_force_restart', {
          pointer_id: pe.pointerId,
          stroke_state: strokeStateRef.current,
          duplicate_age_ms: duplicatePointerDownAgeMs,
          duplicate_ignore_window_ms: DUPLICATE_POINTERDOWN_IGNORE_WINDOW_MS,
          session_backend: activeSessionBackend,
          current_backend: currentBackendSessionKey,
          session_started_without_trusted_down: sessionStartedWithoutTrustedDownRef.current,
        });
      }
      if (wantsStrokeInput) {
        if (finishingStrokePromiseRef.current) {
          await finishingStrokePromiseRef.current;
        }
        if (isDrawingRef.current || strokeStateRef.current === 'finishing') {
          await requestFinishCurrentStroke();
        }
      }

      const container = containerRef.current;
      if (!container) {
        logTabletTrace('frontend.pointerdown.blocked_no_container', {
          pointer_id: pe.pointerId,
          is_trusted: pe.isTrusted,
        });
        return;
      }

      const activePointerId = activePointerIdRef.current;
      if (activePointerId !== null && activePointerId !== pe.pointerId) {
        const shouldResetSessionForBackendSwitch =
          activeSessionBackend !== null && activeSessionBackend !== currentBackendSessionKey;
        if (!shouldResetSessionForBackendSwitch) {
          logTabletTrace('frontend.pointerdown.blocked_active_pointer_mismatch', {
            pointer_id: pe.pointerId,
            active_pointer_id: activePointerId,
            previous_backend: activeSessionBackend,
            current_backend: currentBackendSessionKey,
            stroke_state: strokeStateRef.current,
            is_drawing: isDrawingRef.current,
          });
          return;
        }
        logTabletTrace('frontend.pointerdown.backend_switch_session_reset', {
          stale_pointer_id: activePointerId,
          incoming_pointer_id: pe.pointerId,
          previous_backend: activeSessionBackend,
          current_backend: currentBackendSessionKey,
        });
        usingRawInput.current = false;
        resetNativeWaitRecoveryState();
        sessionStartedWithoutTrustedDownRef.current = false;
        resetNativeSessionRouter();
        endPointerSession(activePointerId);
      }

      if (!container.contains(document.activeElement)) {
        container.focus({ preventScroll: true });
      }

      if (spacePressed) {
        beginPointerSession(pe.pointerId, pe.isTrusted);
        setIsPanning(true);
        panStartRef.current = { x: pe.clientX, y: pe.clientY };
        return;
      }

      if (currentTool === 'zoom') {
        if (isDrawingRef.current) {
          await requestFinishCurrentStroke();
        }
        isZoomingRef.current = true;
        zoomStartRef.current = {
          x: pe.clientX,
          y: pe.clientY,
          startScale: scale,
        };
        beginPointerSession(pe.pointerId, pe.isTrusted);
        return;
      }

      const canvas = canvasRef.current;
      if (!canvas) {
        logTabletTrace('frontend.pointerdown.blocked_no_canvas', {
          pointer_id: pe.pointerId,
          is_trusted: pe.isTrusted,
          stroke_state: strokeStateRef.current,
        });
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const pointerCanvasPoint = pointerEventToCanvasPoint(canvas, pe, rect);

      const { x: canvasX, y: canvasY } = pointerCanvasPoint;
      logTabletTrace('frontend.pointerdown.dom', {
        pointer_id: pe.pointerId,
        client_x: pe.clientX,
        client_y: pe.clientY,
        screen_x: pe.screenX,
        screen_y: pe.screenY,
        mapped_canvas_x: canvasX,
        mapped_canvas_y: canvasY,
        pressure: pe.pressure,
        tilt_x_deg: pe.tiltX,
        tilt_y_deg: pe.tiltY,
        twist_deg: pe.twist,
        event_type: pe.type,
        is_trusted: pe.isTrusted,
        backend: tabletStateSnapshot.backend,
        active_backend: tabletStateSnapshot.activeBackend,
        is_streaming: tabletStateSnapshot.isStreaming,
      });

      updateShiftLineCursor(canvasX, canvasY);

      if (currentTool === 'eyedropper') {
        startEyedropperSession(pe.pointerId, pe.isTrusted);
        queueEyedropperSample(pe.pointerId, canvasX, canvasY, 'immediate');
        return;
      }

      if (isSelectionToolActive) {
        const handled = handleSelectionPointerDown(canvasX, canvasY, pe);
        if (handled) {
          beginPointerSession(pe.pointerId, pe.isTrusted);
          return;
        }
      }

      if (currentTool === 'move') {
        const handled = handleMovePointerDown(canvasX, canvasY, pe);
        if (handled) {
          beginPointerSession(pe.pointerId, pe.isTrusted);
          return;
        }
      }

      if (currentTool === 'gradient') {
        const handled = handleGradientPointerDown?.(canvasX, canvasY, pe) ?? false;
        if (handled) {
          beginPointerSession(pe.pointerId, pe.isTrusted);
        }
        return;
      }

      if (currentTool === 'transform') {
        const handled = handleTransformPointerDown?.(canvasX, canvasY, pe) ?? false;
        if (handled) {
          beginPointerSession(pe.pointerId, pe.isTrusted);
        }
        return;
      }

      const activeLayer = layers.find((l) => l.id === activeLayerId);
      if (!activeLayerId || !activeLayer?.visible) {
        logTabletTrace('frontend.pointerdown.blocked_inactive_layer', {
          pointer_id: pe.pointerId,
          active_layer_id: activeLayerId,
          has_active_layer: !!activeLayer,
          active_layer_visible: activeLayer?.visible ?? false,
          current_tool: currentTool,
          is_trusted: pe.isTrusted,
        });
        return;
      }

      const tabletState = tabletStateSnapshot;
      const isNativeBackendActive = isNativeTabletStreamingState(tabletState);
      const shouldUseNativeBackend =
        isStrokeTool(currentTool) && isNativeBackendActive && pe.isTrusted;
      const strokeSeedPoints: Array<Omit<QueuedPoint, 'pointIndex'>> = [];
      if (isStrokeTool(currentTool)) {
        if (shouldUseNativeBackend) {
          const nativeBatch = consumeNativeRoutedPoints('pointerdown.seed');
          const resolvedNativePoints = resolveNativeStrokePoints(nativeBatch.events, null);
          const seedBinding = bindNativeSeedToDomPointerDown(
            resolvedNativePoints,
            {
              hostTimeUs: resolvePointerEventHostTimeUsForSeed(pe),
              xPx: pe.clientX,
              yPx: pe.clientY,
            },
            {
              maxTimeDeltaUs: NATIVE_SEED_MAX_TIME_DELTA_US,
              maxDistancePx: NATIVE_SEED_MAX_DISTANCE_PX,
            }
          );
          const acceptedSeedPoints = seedBinding.acceptedPoints;
          const seedState: InputSessionSeedStateLabel =
            acceptedSeedPoints.length > 0
              ? 'seed_bound'
              : seedBinding.rejectedReason
                ? 'seed_rejected'
                : 'seed_empty';
          setDomSeededSession(seedState);
          if (seedBinding.rejectedReason) {
            logTabletTrace('frontend.pointerdown.native_seed_rejected', {
              pointer_id: pe.pointerId,
              reason: seedBinding.rejectedReason,
              read_cursor_seq: nativeBatch.cursor.seq,
              buffer_epoch: nativeBatch.bufferEpoch,
              buffered_native_points: nativeBatch.rawPoints.length,
              resolved_seed_points: resolvedNativePoints.length,
              down_host_time_us: seedBinding.downHostTimeUs,
              time_delta_us: seedBinding.timeDeltaUs,
              distance_px: seedBinding.distancePx,
              skipped_time_check: seedBinding.skippedTimeCheck,
              dom_x_px: pe.clientX,
              dom_y_px: pe.clientY,
              ...getDecisionLabels('seed_rejected'),
            });
          }
          for (const nativePoint of acceptedSeedPoints) {
            const normalized = parseNativeTabletSample(nativePoint);
            if (normalized.phase === 'hover') continue;
            const mapped = mapNativeWindowPxToCanvasPoint(
              canvas,
              rect,
              normalized.xPx,
              normalized.yPx,
              normalized.source
            );
            strokeSeedPoints.push({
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
            });
            logTabletTrace('frontend.pointerdown.native_seed', {
              pointer_id: pe.pointerId,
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
              ...getDecisionLabels(),
            });
          }
          if (strokeSeedPoints.length === 0) {
            if (seedBinding.rejectedReason) {
              recordSessionDrop('seed_rejected', {
                pressure01: clampUnitPressure(pe.pressure),
                pointerId: pe.pointerId,
              });
            } else {
              recordSessionDrop('seed_empty', {
                pressure01: clampUnitPressure(pe.pressure),
                pointerId: pe.pointerId,
              });
            }
            logTabletTrace('frontend.pointerdown.native_seed_empty', {
              pointer_id: pe.pointerId,
              read_cursor_seq: nativeBatch.cursor.seq,
              buffer_epoch: nativeBatch.bufferEpoch,
              buffered_native_points: nativeBatch.rawPoints.length,
              seed_rejected_reason: seedBinding.rejectedReason,
              seed_time_delta_us: seedBinding.timeDeltaUs,
              seed_distance_px: seedBinding.distancePx,
              seed_skipped_time_check: seedBinding.skippedTimeCheck,
              ...getDecisionLabels(seedBinding.rejectedReason ? 'seed_rejected' : 'seed_empty'),
            });
          }
        } else {
          setDomSeededSession('seed_bound');
          const normalized = parsePointerEventSample(pe);
          const ingressBatch = routePointerIngressPoints('pointerdown.pointerevent_seed', [
            {
              seq: 0,
              stroke_id: pe.pointerId,
              pointer_id: pe.pointerId,
              source: normalized.source,
              phase: 'down',
              x_px: pe.clientX,
              y_px: pe.clientY,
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
          const routedSeed = ingressBatch.events[0];
          if (routedSeed) {
            const routedSample = parseNativeTabletSample(routedSeed);
            strokeSeedPoints.push({
              x: pointerCanvasPoint.x,
              y: pointerCanvasPoint.y,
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
            });
          }
          logTabletTrace('frontend.pointerdown.pointerevent_seed', {
            pointer_id: pe.pointerId,
            phase: 'down',
            source: normalized.source,
            client_x: pe.clientX,
            client_y: pe.clientY,
            mapped_canvas_x: pointerCanvasPoint.x,
            mapped_canvas_y: pointerCanvasPoint.y,
            pressure_0_1: normalized.pressure,
            host_time_us: normalized.hostTimeUs,
            device_time_us: normalized.deviceTimeUs,
            ...getDecisionLabels(),
          });
        }
      }

      let constrainedDown = { x: canvasX, y: canvasY };
      let preferredDownPoint: Omit<QueuedPoint, 'pointIndex'> | undefined;
      const classicShiftAnchor = lineMode === 'classic' ? getShiftLineAnchor() : null;
      const shiftPressedAtPointerDown = pe.shiftKey || classicShiftPressedRef.current;
      if (isStrokeTool(currentTool)) {
        preferredDownPoint =
          strokeSeedPoints.find((point) => point.phase === 'down') ?? strokeSeedPoints[0];
        const downX = preferredDownPoint?.x ?? canvasX;
        const downY = preferredDownPoint?.y ?? canvasY;
        const shouldUseClassicGesture = lineMode === 'classic' && shiftPressedAtPointerDown;
        if (!shouldUseClassicGesture) {
          logClassicShiftDiag('pointerdown.classic_disabled', {
            pointer_id: pe.pointerId,
            line_mode: lineMode,
            shift_pressed_at_pointerdown: shiftPressedAtPointerDown,
            pointer_event_shift_key: pe.shiftKey,
            classic_shift_pressed_ref: classicShiftPressedRef.current,
            classic_anchor_exists: classicShiftAnchor !== null,
            down_x: downX,
            down_y: downY,
          });
          classicShiftPressedRef.current = false;
          lockShiftLine({ x: downX, y: downY });
          constrainedDown = constrainShiftLinePoint(downX, downY);
          classicGestureRef.current = null;
        } else {
          classicShiftPressedRef.current = true;
          constrainedDown = { x: downX, y: downY };
          classicGestureRef.current = {
            pointerId: pe.pointerId,
            down: { x: downX, y: downY },
            anchor: classicShiftAnchor,
            deferClickCandidate: false,
            downPressure:
              typeof preferredDownPoint?.pressure === 'number'
                ? preferredDownPoint.pressure
                : typeof pe.pressure === 'number'
                  ? pe.pressure
                  : null,
            moved: false,
            axis: null,
            constraintActive: true,
          };
          logClassicShiftDiag(
            'pointerdown.classic_arm',
            {
              pointer_id: pe.pointerId,
              line_mode: lineMode,
              shift_pressed_at_pointerdown: shiftPressedAtPointerDown,
              pointer_event_shift_key: pe.shiftKey,
              classic_anchor_exists: classicShiftAnchor !== null,
              down_x: downX,
              down_y: downY,
            },
            classicGestureRef.current
          );
        }
        lastInputPosRef.current = { x: constrainedDown.x, y: constrainedDown.y };
        currentStrokeDownRef.current = { x: constrainedDown.x, y: constrainedDown.y };
      }

      beginPointerSession(pe.pointerId, pe.isTrusted);
      usingRawInput.current = false;

      if (!isStrokeTool(currentTool)) {
        logClassicShiftDiag('pointerdown.non_stroke_tool', {
          pointer_id: pe.pointerId,
          tool: currentTool,
          line_mode: lineMode,
        });
        classicGestureRef.current = null;
        return;
      }

      const fallbackTimestampMs = Number.isFinite(pe.timeStamp) ? pe.timeStamp : performance.now();
      const shouldBuildClassicImmediateSegment =
        lineMode === 'classic' && shiftPressedAtPointerDown && classicShiftAnchor !== null;
      const constrainedSeedPoints = shouldBuildClassicImmediateSegment
        ? (() => {
            const seedSource = preferredDownPoint?.source ?? 'pointerevent';
            const seedTiltX = preferredDownPoint?.tiltX ?? 0;
            const seedTiltY = preferredDownPoint?.tiltY ?? 0;
            const seedRotation = preferredDownPoint?.rotation ?? 0;
            const endTimestampMs = Number.isFinite(preferredDownPoint?.timestampMs)
              ? (preferredDownPoint?.timestampMs ?? fallbackTimestampMs)
              : fallbackTimestampMs;
            const startTimestampMs = Math.max(0, endTimestampMs - 1);
            const endHostTimeUs = Number.isFinite(preferredDownPoint?.hostTimeUs)
              ? (preferredDownPoint?.hostTimeUs ?? Math.max(0, Math.round(endTimestampMs * 1000)))
              : Math.max(0, Math.round(endTimestampMs * 1000));
            const startHostTimeUs = Math.max(0, Math.round(startTimestampMs * 1000));
            const seedDeviceTimeUs = Number.isFinite(preferredDownPoint?.deviceTimeUs)
              ? (preferredDownPoint?.deviceTimeUs ?? endHostTimeUs)
              : endHostTimeUs;
            const startPressure = clampUnitPressure(
              classicShiftAnchor?.pressure,
              preferredDownPoint?.pressure ?? pe.pressure
            );
            const endPressure = resolveClassicLineEndPressure(
              preferredDownPoint?.pressure ?? pe.pressure,
              tabletStateSnapshot,
              startPressure
            );
            logClassicShiftDiag(
              'pointerdown.classic_initial_segment_built',
              {
                pointer_id: pe.pointerId,
                segment_start_x: classicShiftAnchor?.x ?? null,
                segment_start_y: classicShiftAnchor?.y ?? null,
                segment_end_x: constrainedDown.x,
                segment_end_y: constrainedDown.y,
              },
              classicGestureRef.current
            );
            return [
              {
                x: classicShiftAnchor!.x,
                y: classicShiftAnchor!.y,
                pressure: startPressure,
                tiltX: seedTiltX,
                tiltY: seedTiltY,
                rotation: seedRotation,
                timestampMs: startTimestampMs,
                source: seedSource,
                phase: 'down' as const,
                hostTimeUs: startHostTimeUs,
                deviceTimeUs: seedDeviceTimeUs,
              },
              {
                x: constrainedDown.x,
                y: constrainedDown.y,
                pressure: endPressure,
                tiltX: seedTiltX,
                tiltY: seedTiltY,
                rotation: seedRotation,
                timestampMs: endTimestampMs,
                source: seedSource,
                phase: 'move' as const,
                hostTimeUs: endHostTimeUs,
                deviceTimeUs: seedDeviceTimeUs,
              },
            ];
          })()
        : strokeSeedPoints.length > 0
          ? strokeSeedPoints.map((point, index) => {
              if (index === 0) {
                return { ...point, x: constrainedDown.x, y: constrainedDown.y };
              }
              const constrained =
                lineMode === 'classic'
                  ? resolveClassicGesturePoint(pe.pointerId, point.x, point.y)
                  : constrainShiftLinePoint(point.x, point.y);
              return {
                ...point,
                x: constrained.x,
                y: constrained.y,
              };
            })
          : shouldUseNativeBackend
            ? []
            : [
                {
                  x: constrainedDown.x,
                  y: constrainedDown.y,
                  pressure: 0,
                  tiltX: 0,
                  tiltY: 0,
                  rotation: 0,
                  timestampMs: fallbackTimestampMs,
                  source: 'pointerevent' as const,
                  phase: 'down' as const,
                  hostTimeUs: Math.max(0, Math.round(fallbackTimestampMs * 1000)),
                  deviceTimeUs: 0,
                  physicalXPx: normalizedPointerDownPhysicalX(pe),
                  physicalYPx: normalizedPointerDownPhysicalY(pe),
                },
              ];

      if (shouldUseNativeBackend && constrainedSeedPoints.length === 0) {
        isDrawingRef.current = false;
        useFileStore.getState().setWebDraftStrokeActive(false);
        strokeStateRef.current = 'idle';
        pendingPointsRef.current = [];
        pendingEndRef.current = false;
        logTabletTrace('frontend.pointerdown.await_native_seed', {
          pointer_id: pe.pointerId,
          is_trusted: pe.isTrusted,
          source: tabletStateSnapshot.currentPoint?.source ?? null,
          read_cursor_seq: getIngressCursorSnapshot().seq,
          ...getDecisionLabels('seed_empty'),
        });
        return;
      }

      onBeforeCanvasMutation?.();

      isDrawingRef.current = true;
      useFileStore.getState().setWebDraftStrokeActive(true);

      strokeStateRef.current = 'starting';
      pendingPointsRef.current = constrainedSeedPoints
        .map((point) => {
          const idx = pointIndexRef.current++;
          latencyProfilerRef.current.markInputReceived(idx, pe);
          return finalizeQueuedPoint({
            ...point,
            pointIndex: idx,
          });
        })
        .filter((point): point is QueuedPoint => point !== null);
      pendingEndRef.current = false;
      for (let i = 0; i < pendingPointsRef.current.length; i += 1) {
        window.__strokeDiagnostics?.onPointBuffered();
      }

      window.__strokeDiagnostics?.onStrokeStart();
      await runStrokeBootstrap(async () => {
        await captureBeforeImage();
        await initializeBrushStroke();
      });
    },
    [
      markDomPointerActivity,
      leaveFocusIsolation,
      containerRef,
      spacePressed,
      setIsPanning,
      panStartRef,
      currentTool,
      isDrawingRef,
      strokeStateRef,
      getNowMs,
      requestFinishCurrentStroke,
      isZoomingRef,
      zoomStartRef,
      scale,
      canvasRef,
      updateShiftLineCursor,
      startEyedropperSession,
      queueEyedropperSample,
      isSelectionToolActive,
      handleSelectionPointerDown,
      handleMovePointerDown,
      handleGradientPointerDown,
      handleTransformPointerDown,
      layers,
      activeLayerId,
      lockShiftLine,
      constrainShiftLinePoint,
      getShiftLineAnchor,
      lineMode,
      lastInputPosRef,
      resolveClassicGesturePoint,
      resolveClassicLineEndPressure,
      resolvePendingNativeTailGrace,
      beginPointerSession,
      consumeNativeRoutedPoints,
      routePointerIngressPoints,
      getIngressCursorSnapshot,
      resetNativeSessionRouter,
      resetNativeWaitRecoveryState,
      usingRawInput,
      onBeforeCanvasMutation,
      pointIndexRef,
      latencyProfilerRef,
      pendingPointsRef,
      pendingEndRef,
      runStrokeBootstrap,
      captureBeforeImage,
      initializeBrushStroke,
      endPointerSession,
      finalizeQueuedPoint,
      getDecisionLabels,
      recordSessionDrop,
      setDomSeededSession,
    ]
  );

  useEffect(() => {
    let rafId = 0;
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;

      if (focusIsolationRef.current) {
        discardBufferedNativePoints('native_pump.focus_isolation_discard');
        rafId = requestAnimationFrame(tick);
        return;
      }

      const canvasInputLocked = useUiInteractionStore.getState().isCanvasInputLocked;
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
        spacePressed || isPanningRef.current || isZoomingRef.current || currentTool === 'move';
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
        domInactiveForMs >= DOM_POINTER_ACTIVITY_TIMEOUT_MS;

      if (shouldPumpNative) {
        const nativeBatch = consumeNativeRoutedPoints('native_pump');
        if (nativeBatch.events.length > 0) {
          recordNativePrimaryConsume('native_pump', nativeBatch.events.length);
          const canvas = canvasRef.current;
          if (canvas) {
            const rect = canvas.getBoundingClientRect();
            const resolvedNativePoints = nativeBatch.events;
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

              if (!isDrawingRef.current) {
                bootstrapNativeStrokeFromIngress(nativePoint, normalized, mapped, {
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

              const state = strokeStateRef.current;
              if (state === 'starting') {
                pendingPointsRef.current.push(queuedPoint);
                window.__strokeDiagnostics?.onPointBuffered();
              } else if (state === 'active' || state === 'finishing') {
                inputQueueRef.current.push(queuedPoint);
                window.__strokeDiagnostics?.onPointBuffered();
              }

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
                    isProximityLeaveTeardown
                      ? 'native_pump_proximity_leave'
                      : 'native_pump_pointerup',
                    'native_pump'
                  ),
                  teardownUnifiedIngressStroke,
                  endPointerSession,
                  requestFinishCurrentStroke,
                });
              }
            }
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
  }, [
    buildNativeTeardownTracePayload,
    cancelPendingNativeTailGrace,
    currentTool,
    spacePressed,
    getNowMs,
    canvasRef,
    layers,
    activeLayerId,
    constrainShiftLinePoint,
    lockShiftLine,
    lineMode,
    getShiftLineAnchor,
    isClassicShiftConstraintActive,
    resolveClassicGesturePoint,
    shouldSkipClassicGesturePoint,
    lastInputPosRef,
    beginPointerSession,
    usingRawInput,
    onBeforeCanvasMutation,
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    pointIndexRef,
    pendingPointsRef,
    inputQueueRef,
    teardownUnifiedIngressStroke,
    endPointerSession,
    requestFinishCurrentStroke,
    captureBeforeImage,
    initializeBrushStroke,
    runStrokeBootstrap,
    bootstrapNativeStrokeFromIngress,
    recordAcceptedNativeTailEvidence,
    maybeHoldNativeTailTeardown,
    consumeNativeRoutedPoints,
    discardBufferedNativePoints,
    recordNativePrimaryConsume,
    armStaleTailIsolation,
    isZoomingRef,
    finalizeQueuedPoint,
    resetNativeWaitRecoveryState,
  ]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      void processPointerDownNative(e.nativeEvent as PointerEvent).catch((error) => {
        // eslint-disable-next-line no-console
        console.error('[Pointer] pointerdown processing failed', error);
      });
    },
    [processPointerDownNative]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      processPointerMoveNative(e.nativeEvent as PointerEvent);
    },
    [processPointerMoveNative]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      processPointerUpNative(e.nativeEvent as PointerEvent);
    },
    [processPointerUpNative]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent) => {
      processPointerUpNative(e.nativeEvent as PointerEvent);
    },
    [processPointerUpNative]
  );

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleRawPointerIngressEvents,
  };
}
