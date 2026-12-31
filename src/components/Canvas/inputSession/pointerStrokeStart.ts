import { documentTarget, sameDocument, inputBlocked } from '@/document/transactions';
import type { MutableRefObject } from 'react';
import { useFileStore } from '@/stores/file';
import { useTabletStore } from '@/stores/tablet';
import { isToneTool } from '@/utils/toneStroke';
import { isStrokeTool, type BrushLineMode, type ToolType } from '@/stores/tool';
import type { QueuedPoint, InputSessionSeedStateLabel, InputSessionDropReasonLabel } from './types';
import type { ClassicGestureState } from './classicShiftSession';
import { logTabletTrace } from '@/utils/tabletTrace';
import {
  isNativeTabletStreamingState,
  parseNativeTabletSample,
  parsePointerEventSample,
  resolveNativeStrokePoints,
} from '../inputUtils';
import { bindNativeSeedToDomPointerDown } from './nativeSeedBinding';
import { waitForPendingSelectionMaskBeforeStroke } from './selectionMaskStrokeGate';

type StrokeSeedPoint = Omit<QueuedPoint, 'pointIndex'>;

interface PointerStrokeStartParams {
  pe: PointerEvent;
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  pointerCanvasPoint: { x: number; y: number };
  currentTool: ToolType;
  layers: Array<{ id: string; visible: boolean; locked?: boolean; type?: string }>;
  activeLayerId: string | null;
  tabletStateSnapshot: ReturnType<typeof useTabletStore.getState>;
  lineMode: BrushLineMode;
  classicGestureRef: MutableRefObject<ClassicGestureState | null>;
  classicShiftPressedRef: MutableRefObject<boolean>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  currentStrokeDownRef: MutableRefObject<{ x: number; y: number } | null>;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingEndRef: MutableRefObject<boolean>;
  usingRawInput: MutableRefObject<boolean>;
  pointIndexRef: MutableRefObject<number>;
  latencyProfilerRef: MutableRefObject<{
    markInputReceived: (idx: number, evt: PointerEvent) => void;
  }>;
  queuedPointSink: {
    replacePendingPoints: (points: QueuedPoint[]) => void;
    clearPendingPoints: () => void;
  };
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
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
    tabletStateSnapshot: ReturnType<typeof useTabletStore.getState>,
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

export async function processPointerStrokeStart(
  params: PointerStrokeStartParams
): Promise<boolean> {
  if (inputBlocked('stroke-end')) return false;
  const strokeOrigin = documentTarget();
  const {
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
    latencyProfilerRef,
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
  } = params;

  const activeLayer = layers.find((l) => l.id === activeLayerId);
  if (
    !activeLayerId ||
    !activeLayer?.visible ||
    (isToneTool(currentTool) &&
      (activeLayer.locked || (activeLayer.type && activeLayer.type !== 'raster')))
  ) {
    logTabletTrace('frontend.pointerdown.blocked_inactive_layer', {
      pointer_id: pe.pointerId,
      active_layer_id: activeLayerId,
      has_active_layer: !!activeLayer,
      active_layer_visible: activeLayer?.visible ?? false,
      current_tool: currentTool,
      is_trusted: pe.isTrusted,
    });
    return true;
  }

  const tabletState = tabletStateSnapshot;
  const isNativeBackendActive = isNativeTabletStreamingState(tabletState);
  const shouldUseNativeBackend = isStrokeTool(currentTool) && isNativeBackendActive && pe.isTrusted;
  const strokeSeedPoints: StrokeSeedPoint[] = [];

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
          maxTimeDeltaUs: nativeSeedMaxTimeDeltaUs,
          maxDistancePx: nativeSeedMaxDistancePx,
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
        const mapped = eventToCanvasPoint(
          canvas,
          { clientX: normalized.xPx, clientY: normalized.yPx },
          rect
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

  const { x: canvasX, y: canvasY } = pointerCanvasPoint;
  let constrainedDown = { x: canvasX, y: canvasY };
  let preferredDownPoint: StrokeSeedPoint | undefined;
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
    return true;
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
    queuedPointSink.clearPendingPoints();
    pendingEndRef.current = false;
    logTabletTrace('frontend.pointerdown.await_native_seed', {
      pointer_id: pe.pointerId,
      is_trusted: pe.isTrusted,
      source: tabletStateSnapshot.currentPoint?.source ?? null,
      read_cursor_seq: getIngressCursorSnapshot().seq,
      ...getDecisionLabels('seed_empty'),
    });
    return true;
  }

  onBeforeCanvasMutation?.();
  isDrawingRef.current = true;
  useFileStore.getState().setWebDraftStrokeActive(true);
  strokeStateRef.current = 'starting';
  queuedPointSink.replacePendingPoints(
    constrainedSeedPoints
      .map((point) => {
        const idx = pointIndexRef.current++;
        latencyProfilerRef.current.markInputReceived(idx, pe);
        return finalizeQueuedPoint({
          ...point,
          pointIndex: idx,
        });
      })
      .filter((point): point is QueuedPoint => point !== null)
  );
  pendingEndRef.current = false;

  window.__strokeDiagnostics?.onStrokeStart();
  await runStrokeBootstrap(async () => {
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
