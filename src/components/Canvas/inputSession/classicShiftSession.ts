import { isToneTool } from '@/utils/toneStroke';
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import type { BrushLineMode, ToolType } from '@/stores/tool';
import { isTabletInputTraceEnabled, logTabletTrace } from '@/utils/tabletTrace';

type ClassicAxis = 'horizontal' | 'vertical';

export interface ClassicGestureState {
  pointerId: number;
  down: { x: number; y: number };
  anchor: { x: number; y: number; pressure: number } | null;
  deferClickCandidate: boolean;
  downPressure: number | null;
  moved: boolean;
  axis: ClassicAxis | null;
  constraintActive: boolean;
}

type ClassicShiftDiagWindow = Window & {
  __classicShiftDiag?: boolean;
};

interface UseClassicShiftSessionParams {
  scale: number;
  lineMode: BrushLineMode;
  currentToolRef: MutableRefObject<ToolType>;
  isDrawingRef: MutableRefObject<boolean>;
  activePointerIdRef: MutableRefObject<number | null>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  currentStrokeDownRef: MutableRefObject<{ x: number; y: number } | null>;
  getShiftLineAnchor: () => { x: number; y: number; pressure: number } | null;
}

const CLASSIC_SHIFT_AXIS_LOCK_THRESHOLD_SCREEN_PX = 4;
const CLASSIC_SHIFT_CLICK_CANCEL_THRESHOLD_SCREEN_PX = 18;

function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser' || isToneTool(tool);
}

function clampUnitPressure(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(0, Math.min(1, fallback));
  }
  return Math.max(0, Math.min(1, value));
}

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

export function useClassicShiftSession({
  scale,
  lineMode,
  currentToolRef,
  isDrawingRef,
  activePointerIdRef,
  lastInputPosRef,
  currentStrokeDownRef,
  getShiftLineAnchor,
}: UseClassicShiftSessionParams) {
  const classicGestureRef = useRef<ClassicGestureState | null>(null);
  const classicShiftPressedRef = useRef(false);

  const logClassicShiftDiag = useCallback(
    (
      scope: string,
      payload: Record<string, unknown>,
      gesture?: ClassicGestureState | null
    ): void => {
      if (!isClassicShiftDiagEnabled()) {
        return;
      }
      const record =
        gesture === undefined
          ? payload
          : { ...payload, ...serializeClassicGestureForDiag(gesture) };
      logTabletTrace(`frontend.classic_shift.${scope}`, record);
      if (!isTabletInputTraceEnabled()) {
        // eslint-disable-next-line no-console
        console.info(`[ClassicShiftDiag][${scope}]`, record);
      }
    },
    []
  );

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
      if (lineMode !== 'classic') {
        logClassicShiftDiag('keydown.skip_non_classic_mode', {
          line_mode: lineMode,
          drawing_active: isDrawingRef.current,
          active_pointer_id: activePointerIdRef.current,
        });
        return;
      }
      if (!isStrokeTool(currentToolRef.current) || !isDrawingRef.current) {
        logClassicShiftDiag('keydown.skip_not_active_stroke', {
          line_mode: lineMode,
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
  }, [
    activePointerIdRef,
    currentStrokeDownRef,
    currentToolRef,
    getClassicThresholdsCanvasPx,
    getShiftLineAnchor,
    isDrawingRef,
    lastInputPosRef,
    lineMode,
    logClassicShiftDiag,
  ]);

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
    [
      hasClassicGestureExceededAxisLockThreshold,
      isClassicShiftConstraintActive,
      logClassicShiftDiag,
    ]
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
    [isClassicShiftConstraintActive, logClassicShiftDiag]
  );

  const resetClassicShiftSession = useCallback(() => {
    classicShiftPressedRef.current = false;
    classicGestureRef.current = null;
  }, []);

  return {
    classicGestureRef,
    classicShiftPressedRef,
    logClassicShiftDiag,
    resetClassicShiftSession,
    resolveClassicGesturePoint,
    resolveClassicLineEndPressure,
    shouldSkipClassicGesturePoint,
    isClassicShiftConstraintActive,
    clampUnitPressure,
    hasClassicGestureExceededAxisLockThreshold,
  };
}
