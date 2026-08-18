import type { MutableRefObject, RefObject } from 'react';
import type { ToolType } from '@/stores/tool';
import type { EyedropperSessionState } from './eyedropperSession';

type EventToCanvasPoint = (
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
) => { x: number; y: number };

interface PointerMoveToolDispatchParams {
  nativeEvent: PointerEvent;
  coalescedEvents: PointerEvent[];
  canvasRef: RefObject<HTMLCanvasElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  currentTool: ToolType;
  isPanningRef: MutableRefObject<boolean>;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  pan: (deltaX: number, deltaY: number) => void;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  isSelectionToolActive: boolean;
  handleSelectionPointerMove: (canvasX: number, canvasY: number, e: PointerEvent) => void;
  handleMovePointerMove: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  handleGradientPointerMove?: (canvasX: number, canvasY: number, e: PointerEvent) => void;
  handleTransformPointerMove?: (canvasX: number, canvasY: number, e: PointerEvent) => void;
  updateShiftLineCursor: (x: number, y: number) => void;
  eyedropperSessionRef: MutableRefObject<EyedropperSessionState>;
  queueEyedropperSample: (
    pointerId: number,
    canvasX: number,
    canvasY: number,
    mode?: 'immediate' | 'raf'
  ) => void;
  eventToCanvasPoint: EventToCanvasPoint;
}

interface PointerMoveToolDispatchResult {
  handled: boolean;
  canvas: HTMLCanvasElement | null;
  rect: DOMRect | null;
  lastEvent: PointerEvent;
  mappedHoverPoint: { x: number; y: number } | null;
}

interface PointerUpToolDispatchParams {
  nativeEvent: PointerEvent;
  completionPrefix: string;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  currentTool: ToolType;
  isPanningRef: MutableRefObject<boolean>;
  setIsPanning: (isPanning: boolean) => void;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  isSelectionToolActive: boolean;
  handleSelectionPointerUp: (
    canvasX: number,
    canvasY: number,
    completion: {
      reason: 'pointerup' | 'pointercancel' | 'lostpointercapture';
      pointerId: number;
    }
  ) => void;
  handleMovePointerUp: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  handleGradientPointerUp?: (canvasX: number, canvasY: number, e: PointerEvent) => void;
  handleTransformPointerUp?: (canvasX: number, canvasY: number, e: PointerEvent) => void;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  eventToCanvasPoint: EventToCanvasPoint;
}

interface PointerDownViewportGestureParams {
  pe: PointerEvent;
  currentTool: ToolType;
  spacePressed: boolean;
  isDrawingRef: MutableRefObject<boolean>;
  requestFinishCurrentStroke: () => Promise<void>;
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
  setIsPanning: (isPanning: boolean) => void;
  isPanningRef: MutableRefObject<boolean>;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  scale: number;
}

interface PointerDownCanvasToolDispatchParams {
  pe: PointerEvent;
  currentTool: ToolType;
  canvasX: number;
  canvasY: number;
  isSelectionToolActive: boolean;
  handleSelectionPointerDown: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  handleMovePointerDown: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  handleGradientPointerDown?: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  handleTransformPointerDown?: (canvasX: number, canvasY: number, e: PointerEvent) => boolean;
  startEyedropperSession: (pointerId: number, isTrusted: boolean) => void;
  queueEyedropperSample: (
    pointerId: number,
    canvasX: number,
    canvasY: number,
    mode?: 'immediate' | 'raf'
  ) => void;
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
}

function getLastCoalescedEvent(events: PointerEvent[], fallback: PointerEvent): PointerEvent {
  return events[events.length - 1] ?? fallback;
}

export function handlePointerMoveToolDispatch(
  params: PointerMoveToolDispatchParams
): PointerMoveToolDispatchResult {
  const {
    nativeEvent,
    coalescedEvents,
    canvasRef,
    containerRef,
    currentTool,
    isPanningRef,
    panStartRef,
    pan,
    isZoomingRef,
    zoomStartRef,
    setScale,
    isSelectionToolActive,
    handleSelectionPointerMove,
    handleMovePointerMove,
    handleGradientPointerMove,
    handleTransformPointerMove,
    updateShiftLineCursor,
    eyedropperSessionRef,
    queueEyedropperSample,
    eventToCanvasPoint,
  } = params;

  const lastEvent = getLastCoalescedEvent(coalescedEvents, nativeEvent);

  if (isPanningRef.current && panStartRef.current) {
    const deltaX = lastEvent.clientX - panStartRef.current.x;
    const deltaY = lastEvent.clientY - panStartRef.current.y;
    pan(deltaX, deltaY);
    panStartRef.current = { x: lastEvent.clientX, y: lastEvent.clientY };
    return {
      handled: true,
      canvas: null,
      rect: null,
      lastEvent,
      mappedHoverPoint: null,
    };
  }

  if (isZoomingRef.current && zoomStartRef.current) {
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
    return {
      handled: true,
      canvas: null,
      rect: null,
      lastEvent,
      mappedHoverPoint: null,
    };
  }

  const canvas = canvasRef.current;
  if (!canvas) {
    return {
      handled: true,
      canvas: null,
      rect: null,
      lastEvent,
      mappedHoverPoint: null,
    };
  }

  if (isSelectionToolActive) {
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(canvas, lastEvent);
    handleSelectionPointerMove(canvasX, canvasY, lastEvent);
    return { handled: true, canvas, rect: null, lastEvent, mappedHoverPoint: null };
  }

  if (currentTool === 'move') {
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(canvas, lastEvent);
    handleMovePointerMove(canvasX, canvasY, lastEvent);
    return { handled: true, canvas, rect: null, lastEvent, mappedHoverPoint: null };
  }

  if (currentTool === 'gradient') {
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(canvas, lastEvent);
    handleGradientPointerMove?.(canvasX, canvasY, lastEvent);
    return { handled: true, canvas, rect: null, lastEvent, mappedHoverPoint: null };
  }

  if (currentTool === 'transform') {
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(canvas, lastEvent);
    handleTransformPointerMove?.(canvasX, canvasY, lastEvent);
    return { handled: true, canvas, rect: null, lastEvent, mappedHoverPoint: null };
  }

  const rect = canvas.getBoundingClientRect();
  const mappedHoverPoint = eventToCanvasPoint(canvas, lastEvent, rect);
  updateShiftLineCursor(mappedHoverPoint.x, mappedHoverPoint.y);

  if (currentTool === 'eyedropper') {
    const eyedropperSession = eyedropperSessionRef.current;
    if (eyedropperSession.active && eyedropperSession.pointerId === nativeEvent.pointerId) {
      queueEyedropperSample(nativeEvent.pointerId, mappedHoverPoint.x, mappedHoverPoint.y);
    }
    return { handled: true, canvas, rect, lastEvent, mappedHoverPoint };
  }

  return { handled: false, canvas, rect, lastEvent, mappedHoverPoint };
}

export function handlePointerUpToolDispatch(params: PointerUpToolDispatchParams): boolean {
  const {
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
  } = params;

  const withCanvasPoint = (handler: (canvasX: number, canvasY: number) => void): void => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { x: canvasX, y: canvasY } = eventToCanvasPoint(canvas, nativeEvent);
    handler(canvasX, canvasY);
  };

  if (isPanningRef.current) {
    isPanningRef.current = false;
    setIsPanning(false);
    panStartRef.current = null;
    teardownUnifiedIngressStroke(`${completionPrefix}.pan_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (isZoomingRef.current) {
    isZoomingRef.current = false;
    zoomStartRef.current = null;
    teardownUnifiedIngressStroke(`${completionPrefix}.zoom_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (isSelectionToolActive) {
    if (
      completionPrefix === 'pointerup' ||
      completionPrefix === 'pointercancel' ||
      completionPrefix === 'lostpointercapture'
    ) {
      withCanvasPoint((canvasX, canvasY) =>
        handleSelectionPointerUp(canvasX, canvasY, {
          reason: completionPrefix,
          pointerId: nativeEvent.pointerId,
        })
      );
    }
    teardownUnifiedIngressStroke(`${completionPrefix}.selection_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (currentTool === 'move') {
    withCanvasPoint((canvasX, canvasY) => handleMovePointerUp(canvasX, canvasY, nativeEvent));
    teardownUnifiedIngressStroke(`${completionPrefix}.move_tool_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (currentTool === 'gradient') {
    withCanvasPoint((canvasX, canvasY) => handleGradientPointerUp?.(canvasX, canvasY, nativeEvent));
    teardownUnifiedIngressStroke(`${completionPrefix}.gradient_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (currentTool === 'transform') {
    withCanvasPoint((canvasX, canvasY) =>
      handleTransformPointerUp?.(canvasX, canvasY, nativeEvent)
    );
    teardownUnifiedIngressStroke(`${completionPrefix}.transform_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  if (currentTool === 'eyedropper') {
    teardownUnifiedIngressStroke(`${completionPrefix}.eyedropper_end`);
    endPointerSession(nativeEvent.pointerId);
    return true;
  }

  return false;
}

export async function handlePointerDownViewportGesture(
  params: PointerDownViewportGestureParams
): Promise<boolean> {
  const {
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
  } = params;

  if (spacePressed) {
    beginPointerSession(pe.pointerId, pe.isTrusted);
    isPanningRef.current = true;
    setIsPanning(true);
    panStartRef.current = { x: pe.clientX, y: pe.clientY };
    return true;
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
    return true;
  }

  return false;
}

export function handlePointerDownCanvasToolDispatch(
  params: PointerDownCanvasToolDispatchParams
): boolean {
  const {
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
  } = params;

  if (currentTool === 'eyedropper') {
    startEyedropperSession(pe.pointerId, pe.isTrusted);
    queueEyedropperSample(pe.pointerId, canvasX, canvasY, 'immediate');
    return true;
  }

  if (isSelectionToolActive) {
    const handled = handleSelectionPointerDown(canvasX, canvasY, pe);
    if (handled) {
      beginPointerSession(pe.pointerId, pe.isTrusted);
      return true;
    }
  }

  if (currentTool === 'move') {
    const handled = handleMovePointerDown(canvasX, canvasY, pe);
    if (handled) {
      beginPointerSession(pe.pointerId, pe.isTrusted);
      return true;
    }
  }

  if (currentTool === 'gradient') {
    const handled = handleGradientPointerDown?.(canvasX, canvasY, pe) ?? false;
    if (handled) {
      beginPointerSession(pe.pointerId, pe.isTrusted);
    }
    return true;
  }

  if (currentTool === 'transform') {
    const handled = handleTransformPointerDown?.(canvasX, canvasY, pe) ?? false;
    if (handled) {
      beginPointerSession(pe.pointerId, pe.isTrusted);
    }
    return true;
  }

  return false;
}
