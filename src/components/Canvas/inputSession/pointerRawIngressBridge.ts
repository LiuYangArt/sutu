import type { MutableRefObject, RefObject } from 'react';
import type { ToolType } from '@/stores/tool';
import { processRawPointerIngress } from './pointerStrokeMove';
import type { QueuedPoint } from './types';

type PointerIngressEvent = Parameters<typeof import('../inputUtils').parseNativeTabletSample>[0];

function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser';
}

interface ProcessPointerRawIngressBridgeParams {
  events: PointerEvent[];
  focusIsolationRef: MutableRefObject<boolean>;
  currentTool: ToolType;
  canvasRef: RefObject<HTMLCanvasElement | null>;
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
  ) => { events: PointerIngressEvent[] };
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

export function processPointerRawIngressBridge({
  events,
  focusIsolationRef,
  currentTool,
  canvasRef,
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
}: ProcessPointerRawIngressBridgeParams): void {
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
  processRawPointerIngress({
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
  });
}
