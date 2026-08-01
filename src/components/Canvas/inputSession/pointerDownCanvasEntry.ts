import type { MutableRefObject, RefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode, ToolType } from '@/stores/tool';
import type { Layer } from '@/stores/document';
import { logTabletTrace } from '@/utils/tabletTrace';
import {
  handlePointerDownCanvasToolDispatch,
  handlePointerDownViewportGesture,
} from './pointerToolDispatch';
import { processPointerStrokeStart } from './pointerStrokeStart';
import type { ClassicGestureState } from './classicShiftSession';
import { parseNativeTabletSample } from '../inputUtils';
import type { InputSessionDropReasonLabel, InputSessionSeedStateLabel, QueuedPoint } from './types';
import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';

interface ProcessPointerDownCanvasEntryParams {
  pe: PointerEvent;
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  currentTool: ToolType;
  spacePressed: boolean;
  scale: number;
  layers: Layer[];
  activeLayerId: string | null;
  lineMode: BrushLineMode;
  tabletStateSnapshot: ReturnType<typeof useTabletStore.getState>;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingEndRef: MutableRefObject<boolean>;
  usingRawInput: MutableRefObject<boolean>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  currentStrokeDownRef: MutableRefObject<{ x: number; y: number } | null>;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  classicShiftPressedRef: MutableRefObject<boolean>;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  isSelectionToolActive: boolean;
  setIsPanning: (isPanning: boolean) => void;
  isPanningRef: MutableRefObject<boolean>;
  updateShiftLineCursor: (x: number, y: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
  handleSelectionPointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleMovePointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleTransformPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  startEyedropperSession: (pointerId: number, isTrusted: boolean) => void;
  queueEyedropperSample: (
    pointerId: number,
    canvasX: number,
    canvasY: number,
    mode?: 'immediate' | 'raf'
  ) => void;
  consumeNativeRoutedPoints: (stage: 'pointerdown.seed') => {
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
  routePointerIngressPoints: (
    stage: 'pointerdown.pointerevent_seed',
    points: Array<Record<string, unknown>>
  ) => { events: Array<Parameters<typeof parseNativeTabletSample>[0]> };
  getIngressCursorSnapshot: () => { seq: number };
  setDomSeededSession: (seedState: InputSessionSeedStateLabel) => void;
  recordSessionDrop: (
    dropReason: InputSessionDropReasonLabel,
    payload: { pressure01: number; pointerId: number }
  ) => void;
  getDecisionLabels: (dropReason?: InputSessionDropReasonLabel) => Record<string, unknown>;
  clampUnitPressure: (value: unknown, fallback?: number) => number;
  resolveClassicLineEndPressure: (
    preferredEndPressure: number | undefined,
    tabletStateSnapshot: ReturnType<typeof import('@/stores/tablet').useTabletStore.getState>,
    startPressure: number
  ) => number;
  resolveClassicGesturePoint: (pointerId: number, x: number, y: number) => { x: number; y: number };
  getShiftLineAnchor: () => { x: number; y: number; pressure: number } | null;
  lockShiftLine: (point: { x: number; y: number }) => void;
  constrainShiftLinePoint: (x: number, y: number) => { x: number; y: number };
  logClassicShiftDiag: (
    scope: string,
    payload: Record<string, unknown>,
    gesture?: ClassicGestureState | null
  ) => void;
  finalizeQueuedPoint: (point: QueuedPoint) => QueuedPoint | null;
  queuedPointSink: {
    pushByStrokeState: (
      point: QueuedPoint,
      strokeState: string,
      options?: { includeFinishing?: boolean }
    ) => boolean;
    replacePendingPoints: (points: QueuedPoint[]) => void;
    clearPendingPoints: () => void;
  };
  onBeforeCanvasMutation?: () => void;
  runStrokeBootstrap: (task: () => Promise<void>) => Promise<void>;
  captureBeforeImage: () => Promise<void>;
  initializeBrushStroke: () => Promise<void>;
  normalizedPointerDownPhysicalX: (event: Pick<PointerEvent, 'clientX'>) => number;
  normalizedPointerDownPhysicalY: (event: Pick<PointerEvent, 'clientY'>) => number;
  resolvePointerEventHostTimeUsForSeed: (evt: Pick<PointerEvent, 'timeStamp'>) => number;
  nativeSeedMaxTimeDeltaUs: number;
  nativeSeedMaxDistancePx: number;
  eventToCanvasPoint: (
    canvas: HTMLCanvasElement,
    event: Pick<PointerEvent, 'clientX' | 'clientY'>,
    rect?: DOMRect
  ) => { x: number; y: number };
}

export async function processPointerDownCanvasEntry(
  params: ProcessPointerDownCanvasEntryParams
): Promise<void> {
  const {
    pe,
    containerRef,
    canvasRef,
    currentTool,
    spacePressed,
    scale,
    layers,
    activeLayerId,
    lineMode,
    tabletStateSnapshot,
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    usingRawInput,
    pointIndexRef,
    latencyProfilerRef,
    lastInputPosRef,
    currentStrokeDownRef,
    classicGestureRef,
    classicShiftPressedRef,
    panStartRef,
    isZoomingRef,
    zoomStartRef,
    isSelectionToolActive,
    setIsPanning,
    isPanningRef,
    updateShiftLineCursor,
    requestFinishCurrentStroke,
    beginPointerSession,
    handleSelectionPointerDown,
    handleMovePointerDown,
    handleGradientPointerDown,
    handleTransformPointerDown,
    startEyedropperSession,
    queueEyedropperSample,
    consumeNativeRoutedPoints,
    routePointerIngressPoints,
    getIngressCursorSnapshot,
    setDomSeededSession,
    recordSessionDrop,
    getDecisionLabels,
    clampUnitPressure,
    resolveClassicLineEndPressure,
    resolveClassicGesturePoint,
    getShiftLineAnchor,
    lockShiftLine,
    constrainShiftLinePoint,
    logClassicShiftDiag,
    finalizeQueuedPoint,
    queuedPointSink,
    onBeforeCanvasMutation,
    runStrokeBootstrap,
    captureBeforeImage,
    initializeBrushStroke,
    normalizedPointerDownPhysicalX,
    normalizedPointerDownPhysicalY,
    resolvePointerEventHostTimeUsForSeed,
    nativeSeedMaxTimeDeltaUs,
    nativeSeedMaxDistancePx,
    eventToCanvasPoint,
  } = params;

  const container = containerRef.current;
  if (!container) {
    logTabletTrace('frontend.pointerdown.blocked_no_container', {
      pointer_id: pe.pointerId,
      is_trusted: pe.isTrusted,
    });
    return;
  }

  if (!container.contains(document.activeElement)) {
    container.focus({ preventScroll: true });
  }

  if (spacePressed || currentTool === 'zoom') {
    if (
      await handlePointerDownViewportGesture({
        pe,
        currentTool,
        spacePressed,
        isDrawingRef,
        requestFinishCurrentStroke,
        beginPointerSession,
        setIsPanning,
        isPanningRef,
        panStartRef,
        isZoomingRef,
        zoomStartRef,
        scale,
      })
    ) {
      return;
    }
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
  const pointerCanvasPoint = eventToCanvasPoint(canvas, pe, rect);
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

  if (
    handlePointerDownCanvasToolDispatch({
      pe,
      currentTool,
      canvasX,
      canvasY,
      isSelectionToolActive,
      handleSelectionPointerDown,
      handleMovePointerDown,
      handleGradientPointerDown,
      handleTransformPointerDown,
      startEyedropperSession,
      queueEyedropperSample,
      beginPointerSession,
    })
  ) {
    return;
  }

  await processPointerStrokeStart({
    pe,
    canvas,
    rect,
    pointerCanvasPoint,
    currentTool,
    layers,
    activeLayerId,
    tabletStateSnapshot,
    lineMode,
    classicGestureRef,
    classicShiftPressedRef,
    lastInputPosRef,
    currentStrokeDownRef,
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    usingRawInput,
    pointIndexRef,
    latencyProfilerRef: latencyProfilerRef as MutableRefObject<{
      markInputReceived: (idx: number, evt: PointerEvent) => void;
    }>,
    queuedPointSink,
    beginPointerSession,
    consumeNativeRoutedPoints,
    routePointerIngressPoints,
    getIngressCursorSnapshot,
    setDomSeededSession,
    recordSessionDrop,
    getDecisionLabels,
    clampUnitPressure,
    resolveClassicLineEndPressure,
    resolveClassicGesturePoint,
    getShiftLineAnchor,
    lockShiftLine,
    constrainShiftLinePoint,
    logClassicShiftDiag,
    finalizeQueuedPoint,
    onBeforeCanvasMutation,
    runStrokeBootstrap,
    captureBeforeImage,
    initializeBrushStroke,
    normalizedPointerDownPhysicalX,
    normalizedPointerDownPhysicalY,
    resolvePointerEventHostTimeUsForSeed,
    nativeSeedMaxTimeDeltaUs,
    nativeSeedMaxDistancePx,
    eventToCanvasPoint,
  });
}
