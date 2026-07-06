import { useCallback, useRef, useEffect, useState } from 'react';
import {
  useSelectionStore,
  didSelectionChange,
  SelectionPoint,
  type SelectionMode,
  type SelectionSnapshot,
} from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import { useDocumentStore } from '@/stores/document';
import { commitSkysphereCreationPath } from './selectionSkysphereCommit';
import {
  createSelectionPoint,
  deriveSelectionMode,
  shiftMarqueePreview,
} from './selectionMarqueeUtils';
import {
  logLassoHoldConvertSkipped,
  logLassoHoldProbe,
  logLassoHoldSessionFailed,
  logLassoHoldSessionResult,
  logLassoHoldTimeoutArm,
  logLassoHoldTimeoutFire,
  logLassoHoldTimeoutSkipped,
  logLassoHoldTrigger,
  resolvePointerPhysicalPosition,
  summarizeSelectionPath,
  type PointerPositionEventLike,
} from './selectionLassoHoldTrace';
import { buildActiveLassoHoldConversionPath } from './selectionLassoHoldPath';
import { createHoldDetector } from './splineStroke/holdDetector';
import {
  DEFAULT_SPLINE_HOLD_DURATION_MS,
  LASSO_ALT_DRAG_THRESHOLD_PX,
  LASSO_HOLD_STATIONARY_RADIUS_PX,
  isAltKey,
  isSelectionTool,
  type SelectionHandlerResult,
  type TemporaryLassoMode,
  type UseSelectionHandlerProps,
} from './selectionHandlerTypes';

export function useSelectionHandler({
  currentTool,
  splineHoldDurationMs = DEFAULT_SPLINE_HOLD_DURATION_MS,
  startLassoSplineSession,
  isLassoSplineEditingActive,
  onBeforeSelectionMutation,
  onSelectionCommitStart,
  onSelectionCommitted,
  skysphereSelectionContext,
}: UseSelectionHandlerProps): SelectionHandlerResult {
  const {
    isCreating,
    hasSelection,
    isMoving,
    beginSelection,
    addCreationPoint,
    updatePreviewPoint,
    updateCreationRect,
    commitSelection,
    isPointInSelection,
    beginMove,
    updateMove,
    commitMove,
    deselectAll,
    setSelectionMode,
    setLassoMode,
  } = useSelectionStore();

  const startPointRef = useRef<SelectionPoint | null>(null);
  const isSelectingRef = useRef(false);
  const lastPointRef = useRef<SelectionPoint | null>(null);
  const hasDraggedRef = useRef(false);
  const startedOnSelectionRef = useRef(false);

  const selectionHistoryBeforeRef = useRef<SelectionSnapshot | null>(null);

  const polygonalDragStartRef = useRef<SelectionPoint | null>(null);
  const isAltDragFreehandRef = useRef(false);
  const isMouseDownRef = useRef(false);
  const temporaryLassoModeRef = useRef<TemporaryLassoMode | null>(null);
  const lassoHoldDetectorRef = useRef(
    createHoldDetector({
      holdDurationMs: splineHoldDurationMs,
      stationaryRadiusPx: LASSO_HOLD_STATIONARY_RADIUS_PX,
    })
  );
  const lassoHoldTimeoutRef = useRef<number | null>(null);
  const lassoHoldTransitioningRef = useRef(false);
  const startLassoSplineSessionRef = useRef(startLassoSplineSession);
  startLassoSplineSessionRef.current = startLassoSplineSession;
  const isLassoSplineEditingActiveRef = useRef(isLassoSplineEditingActive);
  isLassoSplineEditingActiveRef.current = isLassoSplineEditingActive;

  // Track Alt key state for real-time mode switching during selection
  const [altPressed, setAltPressed] = useState(false);

  // Track previous Alt state to detect transitions
  const prevAltRef = useRef(false);
  // Use ref for immediate Alt state access in event handlers (avoids React state async delay)
  const altPressedRef = useRef(false);
  const shiftPressedRef = useRef(false);
  const ctrlPressedRef = useRef(false);
  const spacePressedRef = useRef(false);

  // Track if the current selection is purely polygonal (no freehand dragging)
  const isPurePolygonalRef = useRef(true);
  const marqueeResizePointRef = useRef<SelectionPoint | null>(null);

  // Use ref to avoid stale closure in event handlers
  const currentToolRef = useRef(currentTool);
  currentToolRef.current = currentTool;
  const previousToolRef = useRef(currentTool);
  const isLassoSplineEditing = useCallback(
    () => isLassoSplineEditingActiveRef.current?.() ?? false,
    []
  );

  const clearLassoHoldTimeout = useCallback((): void => {
    if (lassoHoldTimeoutRef.current !== null) {
      clearTimeout(lassoHoldTimeoutRef.current);
      lassoHoldTimeoutRef.current = null;
    }
  }, []);

  const resetLassoHoldTracking = useCallback((): void => {
    clearLassoHoldTimeout();
    lassoHoldDetectorRef.current.reset();
    lassoHoldTransitioningRef.current = false;
  }, [clearLassoHoldTimeout]);

  const resetGestureRefs = useCallback(
    function resetGestureRefs(): void {
      resetLassoHoldTracking();
      selectionHistoryBeforeRef.current = null;
      isSelectingRef.current = false;
      startPointRef.current = null;
      lastPointRef.current = null;
      polygonalDragStartRef.current = null;
      isAltDragFreehandRef.current = false;
      isMouseDownRef.current = false;
      hasDraggedRef.current = false;
      startedOnSelectionRef.current = false;
      marqueeResizePointRef.current = null;
      temporaryLassoModeRef.current = null;
    },
    [resetLassoHoldTracking]
  );

  const captureBeforeIfNeeded = useCallback(
    function captureBeforeIfNeeded(): void {
      if (selectionHistoryBeforeRef.current) return;
      onBeforeSelectionMutation?.();
      selectionHistoryBeforeRef.current = useSelectionStore.getState().createSnapshot();
    },
    [onBeforeSelectionMutation]
  );

  const finalizeHistoryIfChanged = useCallback(function finalizeHistoryIfChanged(): void {
    const before = selectionHistoryBeforeRef.current;
    if (!before) return;

    const after = useSelectionStore.getState().createSnapshot();
    if (didSelectionChange(before, after)) {
      useHistoryStore.getState().pushSelection(before);
    }

    selectionHistoryBeforeRef.current = null;
  }, []);

  const waitForSelectionCommitSettled = useCallback(
    async (selectionMaskBuildId: number): Promise<void> => {
      const initialState = useSelectionStore.getState();
      if (
        initialState.selectionMaskBuildId !== selectionMaskBuildId ||
        !initialState.selectionMaskPending
      ) {
        return;
      }

      await new Promise<void>((resolve) => {
        let done = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
          }
          unsubscribe();
          resolve();
        };

        const unsubscribe = useSelectionStore.subscribe((state) => {
          if (state.selectionMaskBuildId < selectionMaskBuildId) {
            return;
          }
          if (!state.selectionMaskPending) {
            finish();
          }
        });

        timeoutId = setTimeout(finish, 2000);
      });
    },
    []
  );

  const finalizeCommittedCreationMutation = useCallback(
    async (
      before: SelectionSnapshot,
      mode: SelectionMode,
      selectionMaskBuildId: number
    ): Promise<void> => {
      await waitForSelectionCommitSettled(selectionMaskBuildId);

      const after = useSelectionStore.getState().createSnapshot();
      if (!didSelectionChange(before, after)) {
        return;
      }

      if (onSelectionCommitted) {
        try {
          const handled = await Promise.resolve(onSelectionCommitted({ before, after, mode }));
          if (handled) {
            return;
          }
        } catch (error) {
          console.warn(
            '[Selection] Post-commit handler failed, fallback to selection history',
            error
          );
        }
      }

      useHistoryStore.getState().pushSelection(before);
    },
    [onSelectionCommitted, waitForSelectionCommitSettled]
  );

  const commitSelectionCreationPath = useCallback(
    async (path: SelectionPoint[]): Promise<boolean> => {
      if (isLassoSplineEditing()) {
        resetLassoHoldTracking();
      }

      const state = useSelectionStore.getState();
      const isCreatingSelection = isSelectingRef.current || state.isCreating;
      if (!isCreatingSelection) return false;

      const pathSnapshot = path.map((point) => ({ ...point }));
      useSelectionStore.setState((selectionState) => ({
        ...selectionState,
        creationPoints: pathSnapshot,
        previewPoint: null,
      }));

      const before = selectionHistoryBeforeRef.current;
      const mode = state.selectionMode;
      const { width, height } = useDocumentStore.getState();
      if (pathSnapshot.length >= 3) {
        onSelectionCommitStart?.({
          path: pathSnapshot,
          mode,
        });
      }
      setLassoMode(isPurePolygonalRef.current ? 'polygonal' : 'freehand');
      const selectionMaskBuildId = skysphereSelectionContext?.enabled
        ? commitSkysphereCreationPath({
            path: pathSnapshot,
            mode,
            context: skysphereSelectionContext,
          })
        : (() => {
            commitSelection(width, height);
            return useSelectionStore.getState().selectionMaskBuildId;
          })();
      selectionHistoryBeforeRef.current = null;
      if (before) {
        void finalizeCommittedCreationMutation(before, mode, selectionMaskBuildId);
      }
      resetGestureRefs();
      return true;
    },
    [
      commitSelection,
      finalizeCommittedCreationMutation,
      isLassoSplineEditing,
      onSelectionCommitStart,
      resetGestureRefs,
      resetLassoHoldTracking,
      setLassoMode,
      skysphereSelectionContext,
    ]
  );

  const commitCreationIfNeeded = useCallback(
    function commitCreationIfNeeded(): void {
      const state = useSelectionStore.getState();
      const isCreatingSelection = isSelectingRef.current || state.isCreating;
      if (!isCreatingSelection || isLassoSplineEditing()) return;
      void commitSelectionCreationPath(state.creationPoints);
    },
    [commitSelectionCreationPath, isLassoSplineEditing]
  );

  const restoreSelectionCreationPath = useCallback(
    (path: SelectionPoint[]): void => {
      const restoredPath = path.map((point) => ({ ...point }));
      useSelectionStore.setState((selectionState) => ({
        ...selectionState,
        isCreating: true,
        creationPoints: restoredPath,
        previewPoint: null,
        creationStart: restoredPath[0] ?? null,
      }));
      isSelectingRef.current = true;
      startPointRef.current = restoredPath[0] ?? null;
      lastPointRef.current = restoredPath[restoredPath.length - 1] ?? null;
      polygonalDragStartRef.current = null;
      isAltDragFreehandRef.current = false;
      isMouseDownRef.current = false;
      hasDraggedRef.current = false;
      startedOnSelectionRef.current = false;
      marqueeResizePointRef.current = restoredPath[restoredPath.length - 1] ?? null;
      resetLassoHoldTracking();
    },
    [resetLassoHoldTracking]
  );

  const resetModifierState = useCallback(function resetModifierState(): void {
    prevAltRef.current = false;
    altPressedRef.current = false;
    setAltPressed(false);
    shiftPressedRef.current = false;
    ctrlPressedRef.current = false;
    spacePressedRef.current = false;
  }, []);

  const isLassoCreationActive = useCallback((): boolean => {
    return currentToolRef.current === 'lasso' || temporaryLassoModeRef.current !== null;
  }, []);

  const triggerLassoHoldConversion = useCallback((): void => {
    const startLassoSplineSession = startLassoSplineSessionRef.current;
    if (!startLassoSplineSession || lassoHoldTransitioningRef.current || isLassoSplineEditing()) {
      logLassoHoldConvertSkipped({
        reason: !startLassoSplineSession
          ? 'session-disabled'
          : lassoHoldTransitioningRef.current
            ? 'transitioning'
            : 'already-editing',
      });
      return;
    }

    const selectionState = useSelectionStore.getState();
    if (!isLassoCreationActive() || !selectionState.isCreating || !isSelectingRef.current) {
      logLassoHoldConvertSkipped({
        reason: 'invalid-selection-state',
        current_tool: currentToolRef.current,
        is_creating: selectionState.isCreating,
        is_selecting_ref: isSelectingRef.current,
        point_count: selectionState.creationPoints.length,
      });
      return;
    }
    const path = buildActiveLassoHoldConversionPath({
      creationPoints: selectionState.creationPoints,
      altPressed: altPressedRef.current,
      isMouseDown: isMouseDownRef.current,
      isAltDragFreehand: isAltDragFreehandRef.current,
      polygonalDragStartPoint: polygonalDragStartRef.current,
      lastPoint: lastPointRef.current,
    });
    if (path.length < 3) {
      logLassoHoldConvertSkipped({
        reason: 'insufficient-points',
        point_count: path.length,
      });
      return;
    }

    logLassoHoldTrigger({
      hold_duration_ms: splineHoldDurationMs,
      ...summarizeSelectionPath(path),
    });
    lassoHoldTransitioningRef.current = true;
    void Promise.resolve(startLassoSplineSession(path))
      .then((started) => {
        logLassoHoldSessionResult({
          started,
          point_count: path.length,
        });
      })
      .catch((error) => {
        console.error('[LassoSpline] failed to start lasso spline session', error);
        logLassoHoldSessionFailed({
          message: error instanceof Error ? error.message : String(error),
          point_count: path.length,
        });
      })
      .finally(() => {
        clearLassoHoldTimeout();
        lassoHoldDetectorRef.current.reset();
        lassoHoldTransitioningRef.current = false;
      });
  }, [clearLassoHoldTimeout, isLassoCreationActive, isLassoSplineEditing, splineHoldDurationMs]);

  const scheduleLassoHoldTimeout = useCallback((): void => {
    clearLassoHoldTimeout();
    const startLassoSplineSession = startLassoSplineSessionRef.current;
    if (!startLassoSplineSession || !isLassoCreationActive() || isLassoSplineEditing()) {
      logLassoHoldTimeoutSkipped({
        reason: !startLassoSplineSession
          ? 'session-disabled'
          : !isLassoCreationActive()
            ? 'tool-mismatch'
            : 'already-editing',
        current_tool: currentToolRef.current,
      });
      return;
    }
    const selectionState = useSelectionStore.getState();
    const path = buildActiveLassoHoldConversionPath({
      creationPoints: selectionState.creationPoints,
      altPressed: altPressedRef.current,
      isMouseDown: isMouseDownRef.current,
      isAltDragFreehand: isAltDragFreehandRef.current,
      polygonalDragStartPoint: polygonalDragStartRef.current,
      lastPoint: lastPointRef.current,
    });
    if (!selectionState.isCreating || path.length < 3 || !isSelectingRef.current) {
      logLassoHoldTimeoutSkipped({
        reason: 'selection-not-ready',
        is_creating: selectionState.isCreating,
        point_count: path.length,
        is_selecting_ref: isSelectingRef.current,
      });
      return;
    }
    logLassoHoldTimeoutArm({
      hold_duration_ms: splineHoldDurationMs,
      point_count: path.length,
    });
    lassoHoldTimeoutRef.current = window.setTimeout(() => {
      lassoHoldTimeoutRef.current = null;
      logLassoHoldTimeoutFire({
        hold_duration_ms: splineHoldDurationMs,
        point_count: useSelectionStore.getState().creationPoints.length,
      });
      triggerLassoHoldConversion();
    }, splineHoldDurationMs);
  }, [
    clearLassoHoldTimeout,
    isLassoCreationActive,
    isLassoSplineEditing,
    splineHoldDurationMs,
    triggerLassoHoldConversion,
  ]);

  const trackLassoHoldPoint = useCallback(
    (point: SelectionPoint, phase: 'down' | 'move' | 'up', event?: PointerPositionEventLike) => {
      const startLassoSplineSession = startLassoSplineSessionRef.current;
      if (!startLassoSplineSession || !isLassoCreationActive() || isLassoSplineEditing()) {
        return;
      }
      const decision = lassoHoldDetectorRef.current.push({
        phase,
        x: point.x,
        y: point.y,
        ...resolvePointerPhysicalPosition(event ?? { clientX: NaN, clientY: NaN }),
      });
      if (phase === 'down' || decision.triggered || decision.heldDurationMs === 0) {
        logLassoHoldProbe({
          phase,
          point_x: point.x,
          point_y: point.y,
          displacement_px: decision.displacementPx,
          held_duration_ms: decision.heldDurationMs,
          triggered: decision.triggered,
          point_count: useSelectionStore.getState().creationPoints.length,
        });
      }
      if (decision.triggered) {
        triggerLassoHoldConversion();
        return;
      }
      if (phase === 'up') {
        resetLassoHoldTracking();
        return;
      }
      const shouldRestartTimeout =
        phase === 'down' || (phase === 'move' && decision.heldDurationMs === 0);
      if (shouldRestartTimeout) {
        scheduleLassoHoldTimeout();
      }
    },
    [
      isLassoCreationActive,
      isLassoSplineEditing,
      resetLassoHoldTracking,
      scheduleLassoHoldTimeout,
      triggerLassoHoldConversion,
    ]
  );

  useEffect(() => {
    lassoHoldDetectorRef.current = createHoldDetector({
      holdDurationMs: splineHoldDurationMs,
      stationaryRadiusPx: LASSO_HOLD_STATIONARY_RADIUS_PX,
    });
    clearLassoHoldTimeout();
    const selectionState = useSelectionStore.getState();
    if (
      currentTool === 'lasso' &&
      selectionState.isCreating &&
      selectionState.creationPoints.length >= 3 &&
      isSelectingRef.current &&
      !isLassoSplineEditing()
    ) {
      scheduleLassoHoldTimeout();
    }
  }, [
    clearLassoHoldTimeout,
    currentTool,
    isLassoSplineEditing,
    scheduleLassoHoldTimeout,
    splineHoldDurationMs,
  ]);

  // Listen for Alt key changes globally
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isLassoSplineEditing()) {
        return;
      }
      if (e.code === 'Escape') {
        resetGestureRefs();
        return;
      }

      if (isAltKey(e.code)) {
        const tool = currentToolRef.current;
        // 选区工具下阻止 Alt 默认行为，避免 Windows 抢占菜单焦点。
        if (isSelectionTool(tool) || temporaryLassoModeRef.current !== null) {
          e.preventDefault();
        }
        // When Alt is pressed during lasso selection, anchor current position
        if (
          isLassoCreationActive() &&
          isSelectingRef.current &&
          lastPointRef.current &&
          !prevAltRef.current
        ) {
          // Anchoring a point when switching to polygonal mode
          addCreationPoint({ ...lastPointRef.current, type: 'polygonal' });
          isAltDragFreehandRef.current = false;
        }
        prevAltRef.current = true;
        altPressedRef.current = true;
        setAltPressed(true);
      }

      if (e.key === 'Shift') {
        shiftPressedRef.current = true;
      }

      if (e.key === 'Control') {
        ctrlPressedRef.current = true;
      }

      if (e.code === 'Space') {
        const tool = currentToolRef.current;
        if (tool === 'select' && isSelectingRef.current) {
          e.preventDefault();
          spacePressedRef.current = true;
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (isLassoSplineEditing()) {
        return;
      }
      if (isAltKey(e.code)) {
        const tool = currentToolRef.current;
        if (isSelectionTool(tool) || temporaryLassoModeRef.current !== null) {
          e.preventDefault();
        }
        // When releasing Alt during lasso selection:
        if (isLassoCreationActive() && isSelectingRef.current && prevAltRef.current) {
          commitCreationIfNeeded();
        }

        prevAltRef.current = false;
        altPressedRef.current = false;
        setAltPressed(false);
      }

      if (e.key === 'Shift') {
        shiftPressedRef.current = false;
      }

      if (e.key === 'Control') {
        ctrlPressedRef.current = false;
      }

      if (e.code === 'Space') {
        const tool = currentToolRef.current;
        if (tool === 'select' && isSelectingRef.current) {
          e.preventDefault();
        }
        spacePressedRef.current = false;
      }
    };

    const handleBlur = () => {
      // Windows 下 Alt 可能触发原生菜单焦点并丢失 keyup，这里兜底重置。
      resetModifierState();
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
    addCreationPoint,
    commitCreationIfNeeded,
    isLassoCreationActive,
    isLassoSplineEditing,
    resetGestureRefs,
    resetModifierState,
  ]);

  const isSelectionToolActive = isSelectionTool(currentTool);

  useEffect(() => {
    const prevTool = previousToolRef.current;
    const wasSelectionTool = isSelectionTool(prevTool);
    const isSelectionToolNow = isSelectionTool(currentTool);
    if (isLassoSplineEditing()) {
      previousToolRef.current = currentTool;
      return;
    }
    if (wasSelectionTool && !isSelectionToolNow) {
      commitCreationIfNeeded();
    }
    previousToolRef.current = currentTool;
  }, [commitCreationIfNeeded, currentTool, isLassoSplineEditing]);

  // Effective lasso mode: Alt pressed = polygonal, otherwise freehand
  const effectiveLassoMode = altPressed ? 'polygonal' : 'freehand';

  const handleSelectionPointerDown = useCallback(
    (canvasX: number, canvasY: number, e: PointerEvent | React.PointerEvent): boolean => {
      if (!isSelectionToolActive && temporaryLassoModeRef.current === null) return false;
      if (isLassoSplineEditing()) return true;

      isMouseDownRef.current = true;
      const isAltPressed = temporaryLassoModeRef.current === 'polygonal' || e.altKey;
      const point = createSelectionPoint(canvasX, canvasY, isAltPressed ? 'polygonal' : 'freehand');

      hasDraggedRef.current = false;
      startedOnSelectionRef.current = false;

      if (isLassoCreationActive() && isAltPressed && isCreating) {
        lastPointRef.current = point;
        polygonalDragStartRef.current = point;
        isAltDragFreehandRef.current = false;
        trackLassoHoldPoint(point, 'down', e);
        return true;
      }

      const isShift = shiftPressedRef.current || e.shiftKey;
      const isCtrl = ctrlPressedRef.current || e.ctrlKey;
      const isBooleanOp = isShift || isCtrl;

      if (hasSelection && !isBooleanOp) {
        const isLassoPolygonalStart = isLassoCreationActive() && isAltPressed;

        if (!isLassoPolygonalStart) {
          startedOnSelectionRef.current = true;

          if (isPointInSelection(canvasX, canvasY)) {
            captureBeforeIfNeeded();
            beginMove(point);
            return true;
          }

          captureBeforeIfNeeded();
          deselectAll();
          startedOnSelectionRef.current = false;
        } else {
          captureBeforeIfNeeded();
          deselectAll();
          startedOnSelectionRef.current = false;
        }
      }

      captureBeforeIfNeeded();
      startPointRef.current = point;
      lastPointRef.current = point;
      marqueeResizePointRef.current = point;
      isSelectingRef.current = true;

      isPurePolygonalRef.current = isAltPressed;
      const mode = deriveSelectionMode(isShift, isCtrl);

      setSelectionMode(mode);
      beginSelection(point);
      isAltDragFreehandRef.current = false;
      if (isLassoCreationActive()) {
        trackLassoHoldPoint(point, 'down', e);
      }

      return true;
    },
    [
      isSelectionToolActive,
      currentTool,
      isLassoCreationActive,
      isCreating,
      hasSelection,
      beginSelection,
      isPointInSelection,
      isLassoSplineEditing,
      beginMove,
      deselectAll,
      captureBeforeIfNeeded,
      setSelectionMode,
      trackLassoHoldPoint,
    ]
  );

  const handleSelectionPointerMove = useCallback(
    (canvasX: number, canvasY: number, e: PointerEvent | React.PointerEvent): void => {
      if (isLassoSplineEditing()) {
        return;
      }
      // Default type to freehand if not specified, but we'll override it below
      const point = createSelectionPoint(canvasX, canvasY);

      // Handle move mode
      if (isMoving) {
        hasDraggedRef.current = true; // Mark that actual drag happened
        const { width, height } = useDocumentStore.getState();
        updateMove(point, width, height);
        return;
      }

      if (!isSelectingRef.current || !startPointRef.current) return;

      // Always update lastPointRef for tracking current mouse position
      const previousPoint = lastPointRef.current;
      lastPointRef.current = point;

      if (currentTool === 'select') {
        const startPoint = startPointRef.current;
        if (!startPoint) return;

        if (spacePressedRef.current && previousPoint && marqueeResizePointRef.current) {
          const shiftedPreview = shiftMarqueePreview({
            startPoint,
            resizePoint: marqueeResizePointRef.current,
            previousPoint,
            currentPoint: point,
          });

          startPointRef.current = shiftedPreview.startPoint;
          marqueeResizePointRef.current = shiftedPreview.resizePoint;
          updateCreationRect(shiftedPreview.startPoint, shiftedPreview.resizePoint);
          return;
        }

        marqueeResizePointRef.current = point;
        updateCreationRect(startPoint, point);
      } else if (isLassoCreationActive()) {
        const isAltMode = temporaryLassoModeRef.current === 'polygonal' || altPressedRef.current;
        if (isAltMode) {
          if (isMouseDownRef.current) {
            if (isAltDragFreehandRef.current) {
              addCreationPoint({ ...point, type: 'freehand' });
              trackLassoHoldPoint(point, 'move', e);
              isPurePolygonalRef.current = false;
              return;
            }
            if (!polygonalDragStartRef.current) {
              polygonalDragStartRef.current = point;
            } else {
              const dx = point.x - polygonalDragStartRef.current.x;
              const dy = point.y - polygonalDragStartRef.current.y;
              const distance = Math.sqrt(dx * dx + dy * dy);

              if (distance > LASSO_ALT_DRAG_THRESHOLD_PX) {
                if (polygonalDragStartRef.current) {
                  addCreationPoint({ ...polygonalDragStartRef.current, type: 'polygonal' });
                }
                addCreationPoint({ ...point, type: 'freehand' });
                trackLassoHoldPoint(point, 'move', e);
                polygonalDragStartRef.current = null;
                isAltDragFreehandRef.current = true;
                isPurePolygonalRef.current = false;
              }
            }
          } else {
            updatePreviewPoint(point);
            polygonalDragStartRef.current = null;
            isAltDragFreehandRef.current = false;
          }
        } else {
          polygonalDragStartRef.current = null;
          isAltDragFreehandRef.current = false;
          updatePreviewPoint(null);
          addCreationPoint({ ...point, type: 'freehand' });
          trackLassoHoldPoint(point, 'move', e);
          isPurePolygonalRef.current = false;
        }
      }
    },
    [
      currentTool,
      isLassoCreationActive,
      isLassoSplineEditing,
      isMoving,
      updateMove,
      updateCreationRect,
      addCreationPoint,
      updatePreviewPoint,
      trackLassoHoldPoint,
    ]
  );

  const handleSelectionPointerUp = useCallback(
    (canvasX: number, canvasY: number): void => {
      // Always reset mouse down state
      isMouseDownRef.current = false;
      isAltDragFreehandRef.current = false;
      if (isLassoSplineEditing()) {
        return;
      }

      // Handle move mode completion
      if (isMoving) {
        const { width, height } = useDocumentStore.getState();
        // If no actual drag happened, it's a click - deselect
        if (!hasDraggedRef.current) {
          captureBeforeIfNeeded();
          deselectAll();
          finalizeHistoryIfChanged();
        } else {
          commitMove(width, height);
          finalizeHistoryIfChanged();
        }
        hasDraggedRef.current = false;
        startedOnSelectionRef.current = false;
        return;
      }

      // Click on existing selection without drag = deselect
      if (startedOnSelectionRef.current && !hasDraggedRef.current) {
        captureBeforeIfNeeded();
        deselectAll();
        finalizeHistoryIfChanged();
        hasDraggedRef.current = false;
        startedOnSelectionRef.current = false;
        return;
      }

      if (!isSelectingRef.current) return;

      const point = createSelectionPoint(canvasX, canvasY);
      if (isLassoCreationActive()) {
        trackLassoHoldPoint(point, 'up');
      }
      marqueeResizePointRef.current = point;

      // For lasso tool in polygonal mode (Alt pressed), don't commit yet
      // User needs to release Alt to finish (handled in handleKeyUp)
      const isAltLassoMode = temporaryLassoModeRef.current === 'polygonal' || altPressed;
      if (isLassoCreationActive() && isAltLassoMode) {
        // Add the point as a vertex
        addCreationPoint({ ...point, type: 'polygonal' });
        lastPointRef.current = point;
        polygonalDragStartRef.current = null; // Reset for next click
        // Keep isSelectingRef true so user can continue
        return;
      }

      // Commit selection for rect select and freehand lasso
      commitCreationIfNeeded();
    },
    [
      currentTool,
      altPressed,
      isLassoCreationActive,
      isLassoSplineEditing,
      isMoving,
      addCreationPoint,
      commitMove,
      deselectAll,
      captureBeforeIfNeeded,
      finalizeHistoryIfChanged,
      commitCreationIfNeeded,
      trackLassoHoldPoint,
    ]
  );

  const beginTemporaryLasso = useCallback(
    (
      canvasX: number,
      canvasY: number,
      mode: TemporaryLassoMode,
      e: PointerEvent | React.PointerEvent
    ): boolean => {
      temporaryLassoModeRef.current = mode;
      prevAltRef.current = mode === 'polygonal';
      altPressedRef.current = mode === 'polygonal';
      setAltPressed(mode === 'polygonal');
      return handleSelectionPointerDown(canvasX, canvasY, {
        altKey: mode === 'polygonal',
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        clientX: e.clientX,
        clientY: e.clientY,
      } as PointerEvent | React.PointerEvent);
    },
    [handleSelectionPointerDown]
  );

  const moveTemporaryLasso = useCallback(
    (canvasX: number, canvasY: number, e: PointerEvent | React.PointerEvent): void => {
      if (temporaryLassoModeRef.current === null) return;
      handleSelectionPointerMove(canvasX, canvasY, e);
    },
    [handleSelectionPointerMove]
  );

  const endTemporaryLasso = useCallback(
    (canvasX: number, canvasY: number): void => {
      const mode = temporaryLassoModeRef.current;
      if (mode === null) return;
      handleSelectionPointerUp(canvasX, canvasY);
      if (mode === 'freehand') {
        temporaryLassoModeRef.current = null;
      }
    },
    [handleSelectionPointerUp]
  );

  const cancelTemporaryLasso = useCallback((): void => {
    if (temporaryLassoModeRef.current === null) return;
    resetGestureRefs();
    resetModifierState();
  }, [resetGestureRefs, resetModifierState]);

  const handleSelectionDoubleClick = useCallback(
    (_canvasX: number, _canvasY: number): void => {
      if (isLassoSplineEditing()) {
        return;
      }
      // Double-click completes lasso selection (works in both modes)
      if (currentTool === 'lasso' && isCreating) {
        commitCreationIfNeeded();
      }
    },
    [commitCreationIfNeeded, currentTool, isCreating, isLassoSplineEditing]
  );

  return {
    handleSelectionPointerDown,
    handleSelectionPointerMove,
    handleSelectionPointerUp,
    beginTemporaryLasso,
    moveTemporaryLasso,
    endTemporaryLasso,
    cancelTemporaryLasso,
    handleSelectionDoubleClick,
    isSelectionToolActive,
    isCreatingSelection: isCreating,
    isMovingSelection: isMoving,
    effectiveLassoMode,
    commitSelectionCreationPath,
    restoreSelectionCreationPath,
  };
}
