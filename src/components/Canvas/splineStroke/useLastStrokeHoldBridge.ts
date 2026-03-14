import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import type { ToolType } from '@/stores/tool';
import { logTabletTrace } from '@/utils/tabletTrace';
import { STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX } from '../inputSession/StationaryJitterFilter';
import type { QueuedPoint } from '../inputSession/types';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { createHoldDetector } from './holdDetector';
import type { LastStrokeCapture, StrokeCapturePoint } from './types';

const DEFAULT_HOLD_DURATION_MS = 1000;
const HOLD_STATIONARY_RADIUS_PHYSICAL_PX = Math.max(
  6,
  STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX * 18
);

function isStrokeTool(tool: ToolType): tool is LastStrokeCapture['tool'] {
  return tool === 'brush' || tool === 'eraser';
}

interface UseLastStrokeHoldBridgeParams {
  activeLayerId: string | null;
  currentToolRef: MutableRefObject<ToolType>;
  activePointerIdRef: MutableRefObject<number | null>;
  usingRawInputRef: MutableRefObject<boolean>;
  getNowMs: () => number;
  isLastStrokeSplineEditing: () => boolean;
  getLastStrokeSplineBrushSnapshot?: () => BrushRenderConfig | null;
  startLastStrokeSplineSession?: (capture: LastStrokeCapture) => Promise<boolean> | boolean;
  abortCurrentStroke?: () => Promise<void>;
  requestFinishCurrentStroke: () => Promise<void>;
  resetNativeWaitRecoveryState: () => void;
  cancelPendingNativeTailGrace: (reason: string) => boolean;
  buildNativeTeardownTracePayload: (
    teardownReason: string,
    teardownTrigger: string
  ) => Record<string, unknown>;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  discardBufferedNativePoints: () => void;
  resetNativeIngressState: () => void;
  endPointerSession: (pointerId?: number) => void;
  holdDurationMs?: number;
}

export function useLastStrokeHoldBridge({
  activeLayerId,
  currentToolRef,
  activePointerIdRef,
  usingRawInputRef,
  getNowMs,
  isLastStrokeSplineEditing,
  getLastStrokeSplineBrushSnapshot,
  startLastStrokeSplineSession,
  abortCurrentStroke,
  requestFinishCurrentStroke,
  resetNativeWaitRecoveryState,
  cancelPendingNativeTailGrace,
  buildNativeTeardownTracePayload,
  teardownUnifiedIngressStroke,
  discardBufferedNativePoints,
  resetNativeIngressState,
  endPointerSession,
  holdDurationMs = DEFAULT_HOLD_DURATION_MS,
}: UseLastStrokeHoldBridgeParams) {
  const lastStrokeCaptureRef = useRef<LastStrokeCapture | null>(null);
  const lastStrokeHoldDetectorRef = useRef(
    createHoldDetector({
      holdDurationMs,
      stationaryRadiusPx: HOLD_STATIONARY_RADIUS_PHYSICAL_PX,
      nowMs: getNowMs,
    })
  );
  const lastStrokeHoldTriggeringRef = useRef(false);
  const lastStrokeHoldTimeoutRef = useRef<number | null>(null);

  const cloneLastStrokeCapture = useCallback((capture: LastStrokeCapture): LastStrokeCapture => {
    return {
      pointerId: capture.pointerId,
      layerId: capture.layerId,
      tool: capture.tool,
      brushSnapshot: {
        ...capture.brushSnapshot,
      },
      points: capture.points.map((point) => ({ ...point })),
    };
  }, []);

  const resetLastStrokeCapture = useCallback((reason: string): void => {
    if (lastStrokeCaptureRef.current) {
      logTabletTrace('frontend.spline.last_stroke_capture_reset', {
        reason,
        point_count: lastStrokeCaptureRef.current.points.length,
      });
    }
    if (lastStrokeHoldTimeoutRef.current !== null) {
      clearTimeout(lastStrokeHoldTimeoutRef.current);
      lastStrokeHoldTimeoutRef.current = null;
    }
    lastStrokeCaptureRef.current = null;
    lastStrokeHoldDetectorRef.current.reset();
    lastStrokeHoldTriggeringRef.current = false;
  }, []);

  const triggerLastStrokeHoldConversion = useCallback(
    (capture: LastStrokeCapture): void => {
      if (!startLastStrokeSplineSession) {
        resetLastStrokeCapture('spline-session-disabled');
        return;
      }
      if (isLastStrokeSplineEditing()) {
        resetLastStrokeCapture('spline-session-already-editing');
        return;
      }

      void (async () => {
        logTabletTrace('frontend.spline.last_stroke_hold_trigger', {
          pointer_id: capture.pointerId,
          layer_id: capture.layerId,
          point_count: capture.points.length,
        });
        cancelPendingNativeTailGrace('spline_hold_convert');
        usingRawInputRef.current = false;
        resetNativeWaitRecoveryState();
        teardownUnifiedIngressStroke(
          'spline_hold.convert',
          buildNativeTeardownTracePayload('spline_hold_convert', 'spline_hold')
        );
        discardBufferedNativePoints();
        resetNativeIngressState();
        endPointerSession(capture.pointerId);

        if (abortCurrentStroke) {
          await abortCurrentStroke();
        } else {
          await requestFinishCurrentStroke();
        }

        const started = await Promise.resolve(startLastStrokeSplineSession(capture));
        if (!started) {
          logTabletTrace('frontend.spline.last_stroke_session_start_failed', {
            pointer_id: capture.pointerId,
            layer_id: capture.layerId,
            point_count: capture.points.length,
          });
        }
      })()
        .catch((error) => {
          console.error('[SplineStroke] failed to convert last stroke hold', error);
        })
        .finally(() => {
          resetLastStrokeCapture('spline-session-convert-complete');
          lastStrokeHoldTriggeringRef.current = false;
        });
    },
    [
      abortCurrentStroke,
      buildNativeTeardownTracePayload,
      cancelPendingNativeTailGrace,
      discardBufferedNativePoints,
      endPointerSession,
      isLastStrokeSplineEditing,
      requestFinishCurrentStroke,
      resetLastStrokeCapture,
      resetNativeIngressState,
      resetNativeWaitRecoveryState,
      startLastStrokeSplineSession,
      teardownUnifiedIngressStroke,
      usingRawInputRef,
    ]
  );

  const scheduleLastStrokeHoldTimeout = useCallback(
    (capture: LastStrokeCapture): void => {
      if (lastStrokeHoldTimeoutRef.current !== null) {
        clearTimeout(lastStrokeHoldTimeoutRef.current);
        lastStrokeHoldTimeoutRef.current = null;
      }
      lastStrokeHoldTimeoutRef.current = window.setTimeout(() => {
        lastStrokeHoldTimeoutRef.current = null;
        if (lastStrokeHoldTriggeringRef.current || isLastStrokeSplineEditing()) {
          return;
        }
        const pendingCapture = lastStrokeCaptureRef.current;
        if (!pendingCapture || pendingCapture.pointerId !== capture.pointerId) {
          return;
        }
        if (pendingCapture.points.length <= 0) {
          return;
        }
        lastStrokeHoldTriggeringRef.current = true;
        const captureSnapshot = cloneLastStrokeCapture(pendingCapture);
        triggerLastStrokeHoldConversion(captureSnapshot);
      }, holdDurationMs);
    },
    [
      cloneLastStrokeCapture,
      holdDurationMs,
      isLastStrokeSplineEditing,
      triggerLastStrokeHoldConversion,
    ]
  );

  useEffect(() => {
    lastStrokeHoldDetectorRef.current = createHoldDetector({
      holdDurationMs,
      stationaryRadiusPx: HOLD_STATIONARY_RADIUS_PHYSICAL_PX,
      nowMs: getNowMs,
    });
    if (lastStrokeHoldTimeoutRef.current !== null) {
      clearTimeout(lastStrokeHoldTimeoutRef.current);
      lastStrokeHoldTimeoutRef.current = null;
    }
    const pendingCapture = lastStrokeCaptureRef.current;
    if (
      pendingCapture &&
      pendingCapture.points.length > 0 &&
      !lastStrokeHoldTriggeringRef.current &&
      !isLastStrokeSplineEditing()
    ) {
      scheduleLastStrokeHoldTimeout(pendingCapture);
    }
  }, [getNowMs, holdDurationMs, isLastStrokeSplineEditing, scheduleLastStrokeHoldTimeout]);

  const appendAcceptedPointToLastStrokeCapture = useCallback(
    (point: QueuedPoint): void => {
      if (isLastStrokeSplineEditing()) {
        return;
      }
      const activeTool = currentToolRef.current;
      if (!isStrokeTool(activeTool) || !activeLayerId) {
        if (point.phase === 'up') {
          resetLastStrokeCapture('non-stroke-tool');
        }
        return;
      }
      const snapshot = getLastStrokeSplineBrushSnapshot?.();
      if (!snapshot) {
        return;
      }

      const pointerId = activePointerIdRef.current ?? lastStrokeCaptureRef.current?.pointerId ?? -1;
      if (pointerId < 0) {
        return;
      }

      let capture = lastStrokeCaptureRef.current;
      if (!capture || point.phase === 'down') {
        capture = {
          pointerId,
          layerId: activeLayerId,
          tool: activeTool,
          brushSnapshot: {
            ...snapshot,
          },
          points: [],
        };
        lastStrokeCaptureRef.current = capture;
        lastStrokeHoldDetectorRef.current.reset();
      }
      if (!capture) return;

      const capturePoint: StrokeCapturePoint = {
        x: point.x,
        y: point.y,
        pressure: point.pressure,
        tiltX: point.tiltX,
        tiltY: point.tiltY,
        rotation: point.rotation,
        timestampMs: point.timestampMs,
        source: point.source,
        phase: point.phase,
        physicalXPx: point.physicalXPx,
        physicalYPx: point.physicalYPx,
      };
      capture.points.push(capturePoint);

      const holdDecision = lastStrokeHoldDetectorRef.current.push({
        phase: capturePoint.phase,
        x: capturePoint.x,
        y: capturePoint.y,
        timestampMs: capturePoint.timestampMs,
        physicalXPx: capturePoint.physicalXPx,
        physicalYPx: capturePoint.physicalYPx,
      });
      if (
        holdDecision.triggered &&
        !lastStrokeHoldTriggeringRef.current &&
        capture.points.length > 0
      ) {
        lastStrokeHoldTriggeringRef.current = true;
        const captureSnapshot = cloneLastStrokeCapture(capture);
        triggerLastStrokeHoldConversion(captureSnapshot);
      } else if (point.phase !== 'up') {
        const shouldRestartTimeout =
          point.phase === 'down' || (point.phase === 'move' && holdDecision.heldDurationMs === 0);
        if (shouldRestartTimeout) {
          scheduleLastStrokeHoldTimeout(capture);
        }
      }

      if (point.phase === 'up') {
        resetLastStrokeCapture('pointer-up-no-hold');
      }
    },
    [
      activeLayerId,
      activePointerIdRef,
      cloneLastStrokeCapture,
      currentToolRef,
      getLastStrokeSplineBrushSnapshot,
      isLastStrokeSplineEditing,
      resetLastStrokeCapture,
      scheduleLastStrokeHoldTimeout,
      triggerLastStrokeHoldConversion,
    ]
  );

  const isHoldTransitioning = useCallback(() => lastStrokeHoldTriggeringRef.current, []);

  return {
    appendAcceptedPointToLastStrokeCapture,
    resetLastStrokeCapture,
    isHoldTransitioning,
  };
}
