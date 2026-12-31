import { publishSelection } from '@/document/selectionWrite';
import {
  observeInteraction,
  inputBlocked,
  documentTarget,
  sameDocument,
} from '@/document/transactions';
import { trackSelectionCommit } from './layerOperations/canvasEditOrder';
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
import { useSettingsStore } from '@/stores/settings';
import {
  isSelectionMaskOperationCancelled,
  prewarmSelectionMaskWorker,
} from '@/stores/selectionMaskOperations';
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
  type LassoCreationMode,
  type SelectionHandlerResult,
  type UseSelectionHandlerProps,
} from './selectionHandlerTypes';

export async function waitForSelectionMaskBuild(selectionMaskBuildId: number): Promise<void> {
  const initialState = useSelectionStore.getState();
  if (
    initialState.selectionMaskBuildId !== selectionMaskBuildId ||
    !initialState.selectionMaskPending
  ) {
    return;
  }

  await new Promise<void>((resolve) => {
    const unsubscribe = useSelectionStore.subscribe((state) => {
      if (state.selectionMaskBuildId !== selectionMaskBuildId || !state.selectionMaskPending) {
        unsubscribe();
        resolve();
      }
    });
  });
}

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
  const isCreating = useSelectionStore((s) => s.isCreating);
  const hasSelection = useSelectionStore((s) => s.hasSelection);
  const isMoving = useSelectionStore((s) => s.isMoving);
  const beginSelection = useSelectionStore((s) => s.beginSelection);
  const addCreationPoint = useSelectionStore((s) => s.addCreationPoint);
  const updatePreviewPoint = useSelectionStore((s) => s.updatePreviewPoint);
  const updateCreationRect = useSelectionStore((s) => s.updateCreationRect);
  const commitSelection = useSelectionStore((s) => s.commitSelection);
  const isPointInSelection = useSelectionStore((s) => s.isPointInSelection);
  const beginMove = useSelectionStore((s) => s.beginMove);
  const updateMove = useSelectionStore((s) => s.updateMove);
  const commitMove = useSelectionStore((s) => s.commitMove);
  const deselectAll = useSelectionStore((s) => s.deselectAll);
  const setSelectionMode = useSelectionStore((s) => s.setSelectionMode);
  const setLassoMode = useSelectionStore((s) => s.setLassoMode);

  useEffect(() => {
    if (isSelectionTool(currentTool)) {
      prewarmSelectionMaskWorker();
    }
  }, [currentTool]);

  const startPointRef = useRef<SelectionPoint | null>(null);
  const isSelectingRef = useRef(false);
  const lastPointRef = useRef<SelectionPoint | null>(null);
  const hasDraggedRef = useRef(false);
  const startedOnSelectionRef = useRef(false);

  const pointerOwner = useRef<number | null>(null);
  useEffect(
    () =>
      observeInteraction('selection', () => {
        const s = useSelectionStore.getState();
        return pointerOwner.current !== null || s.isCreating || s.selectionMaskPending;
      }),
    []
  );
  const gestureOwner = useRef(documentTarget());
  const selectionHistoryBeforeRef = useRef<SelectionSnapshot | null>(null);
  const polygonalDragStartRef = useRef<SelectionPoint | null>(null);
  const isAltDragFreehandRef = useRef(false);
  const isMouseDownRef = useRef(false);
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

  const [altPressed, setAltPressed] = useState(false);

  const prevAltRef = useRef(false);
  const altPressedRef = useRef(false);
  const shiftPressedRef = useRef(false);
  const ctrlPressedRef = useRef(false);
  const spacePressedRef = useRef(false);

  const isPurePolygonalRef = useRef(true);
  const marqueeResizePointRef = useRef<SelectionPoint | null>(null);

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
      pointerOwner.current = null;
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
    },
    [resetLassoHoldTracking]
  );

  const cancelGesture = useCallback(() => {
    const before = selectionHistoryBeforeRef.current;
    const restore = before && sameDocument(gestureOwner.current);
    resetGestureRefs();
    if (restore) useSelectionStore.getState().applySnapshot(before);
  }, [resetGestureRefs]);
  const captureBeforeIfNeeded = useCallback(
    function captureBeforeIfNeeded(): void {
      if (selectionHistoryBeforeRef.current) return;
      onBeforeSelectionMutation?.();
      gestureOwner.current = documentTarget();
      selectionHistoryBeforeRef.current = useSelectionStore.getState().createSnapshot();
    },
    [onBeforeSelectionMutation]
  );

  const finishSelectionGesture = useCallback((action: () => void) => {
    const before = selectionHistoryBeforeRef.current;
    selectionHistoryBeforeRef.current = null;
    if (before && sameDocument(gestureOwner.current))
      publishSelection(action, true, documentTarget(), undefined, before);
  }, []);
  const finalizeCommittedCreationMutation = useCallback(
    async (
      before: SelectionSnapshot,
      mode: SelectionMode,
      selectionMaskBuildId: number
    ): Promise<void> => {
      const owner = gestureOwner.current;
      await waitForSelectionMaskBuild(selectionMaskBuildId);
      if (!sameDocument(owner)) return;

      const settledState = useSelectionStore.getState();
      if (settledState.selectionMaskBuildId !== selectionMaskBuildId) {
        return;
      }
      const after = settledState.createSnapshot();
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

      if (
        sameDocument(owner) &&
        useSelectionStore.getState().selectionMaskBuildId === selectionMaskBuildId
      )
        useHistoryStore.getState().pushSelection(before);
    },
    [onSelectionCommitted]
  );

  const commitSelectionCreationPath = useCallback(
    async (path: SelectionPoint[]): Promise<boolean> => {
      if (isLassoSplineEditing()) {
        resetLassoHoldTracking();
      }

      const state = useSelectionStore.getState();
      const isCreatingSelection = isSelectingRef.current || state.isCreating;
      if (!isCreatingSelection) return false;

      if (selectionHistoryBeforeRef.current && !sameDocument(gestureOwner.current)) {
        resetGestureRefs();
        return false;
      }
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
      let commitPromise: Promise<void> | null = null;
      const directHistory = before && !onSelectionCommitted ? before : undefined;
      const selectionMaskBuildId = skysphereSelectionContext?.enabled
        ? commitSkysphereCreationPath({
            path: pathSnapshot,
            mode,
            context: skysphereSelectionContext,
            historyBefore: directHistory,
          })
        : (() => {
            const featherRadiusPx = useSettingsStore.getState().general.selectionFeatherRadiusPx;
            commitPromise = commitSelection(width, height, featherRadiusPx, directHistory);
            return useSelectionStore.getState().selectionMaskBuildId;
          })();
      selectionHistoryBeforeRef.current = null;
      if (before && !directHistory) {
        trackSelectionCommit(
          selectionMaskBuildId,
          finalizeCommittedCreationMutation(before, mode, selectionMaskBuildId)
        );
      }
      resetGestureRefs();
      if (commitPromise) {
        try {
          await commitPromise;
        } catch (error) {
          if (!isSelectionMaskOperationCancelled(error)) {
            console.error('[Selection] Commit failed', error);
          }
          return false;
        }
      }
      return true;
    },
    [
      commitSelection,
      finalizeCommittedCreationMutation,
      onSelectionCommitted,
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
      if (!isCreatingSelection || isLassoSplineEditing()) {
        return;
      }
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

  useEffect(() => {
    let wasCreating = useSelectionStore.getState().isCreating;
    return useSelectionStore.subscribe((state) => {
      const creationEnded = wasCreating && !state.isCreating;
      wasCreating = state.isCreating;
      if (creationEnded && isSelectingRef.current) {
        resetGestureRefs();
      }
    });
  }, [resetGestureRefs]);

  const isLassoCreationActive = useCallback((): boolean => {
    return currentToolRef.current === 'lasso';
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
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isLassoSplineEditing()) {
        return;
      }
      if (e.code === 'Escape') {
        cancelGesture();
        return;
      }

      if (isAltKey(e.code)) {
        const tool = currentToolRef.current;
        if (isSelectionTool(tool)) {
          e.preventDefault();
        }
        if (
          isLassoCreationActive() &&
          isSelectingRef.current &&
          lastPointRef.current &&
          !prevAltRef.current
        ) {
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
        if (isSelectionTool(tool)) {
          e.preventDefault();
        }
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
      if (pointerOwner.current !== null) cancelGesture();
      // Reset modifiers when native menu focus consumes the matching keyup.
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
    cancelGesture,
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
  const effectiveLassoMode: LassoCreationMode = altPressed ? 'polygonal' : 'freehand';

  const handleSelectionPointerDown = useCallback(
    (canvasX: number, canvasY: number, e: PointerEvent | React.PointerEvent): boolean => {
      if (!isSelectionToolActive) return false;
      if (isLassoSplineEditing()) return true;

      if (
        inputBlocked('selection') ||
        (pointerOwner.current !== null && pointerOwner.current !== e.pointerId)
      )
        return true;
      pointerOwner.current = e.pointerId;
      isMouseDownRef.current = true;
      const isAltPressed = e.altKey;
      const isShiftPressed = e.shiftKey;
      const isCtrlPressed = e.ctrlKey;
      // PointerEvent modifiers define a new gesture because Windows can lose keyup during focus changes.
      prevAltRef.current = isAltPressed;
      altPressedRef.current = isAltPressed;
      setAltPressed(isAltPressed);
      shiftPressedRef.current = isShiftPressed;
      ctrlPressedRef.current = isCtrlPressed;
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

      const isBooleanOp = isShiftPressed || isCtrlPressed;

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
      const mode = deriveSelectionMode(isShiftPressed, isCtrlPressed);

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
      if (
        isLassoSplineEditing() ||
        (pointerOwner.current !== null && pointerOwner.current !== e.pointerId)
      )
        return;
      const point = createSelectionPoint(canvasX, canvasY);
      if (isMoving) {
        hasDraggedRef.current = true; // Mark that actual drag happened
        const { width, height } = useDocumentStore.getState();
        updateMove(point, width, height);
        return;
      }

      if (!isSelectingRef.current || !startPointRef.current) return;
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
        const isAltMode = altPressedRef.current;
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
    (
      canvasX: number,
      canvasY: number,
      _completion?: {
        reason: 'pointerup' | 'pointercancel' | 'lostpointercapture';
        pointerId: number;
      }
    ): void => {
      if (_completion && pointerOwner.current !== _completion.pointerId) return;
      pointerOwner.current = null;
      if (_completion && _completion.reason !== 'pointerup') {
        cancelGesture();
        return;
      }
      isMouseDownRef.current = false;
      isAltDragFreehandRef.current = false;
      if (isLassoSplineEditing()) {
        return;
      }
      if (isMoving) {
        const { width, height } = useDocumentStore.getState();
        if (!hasDraggedRef.current) {
          captureBeforeIfNeeded();
          finishSelectionGesture(deselectAll);
        } else {
          finishSelectionGesture(() => commitMove(width, height));
        }
        hasDraggedRef.current = false;
        startedOnSelectionRef.current = false;
        return;
      }
      if (startedOnSelectionRef.current && !hasDraggedRef.current) {
        captureBeforeIfNeeded();
        finishSelectionGesture(deselectAll);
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

      const isAltLassoMode = altPressedRef.current;
      if (isLassoCreationActive() && isAltLassoMode) {
        addCreationPoint({ ...point, type: 'polygonal' });
        lastPointRef.current = point;
        polygonalDragStartRef.current = null; // Reset for next click
        return;
      }
      commitCreationIfNeeded();
    },
    [
      isLassoCreationActive,
      isLassoSplineEditing,
      isMoving,
      addCreationPoint,
      cancelGesture,
      commitMove,
      deselectAll,
      captureBeforeIfNeeded,
      finishSelectionGesture,
      commitCreationIfNeeded,
      trackLassoHoldPoint,
    ]
  );

  const handleSelectionDoubleClick = useCallback(
    (_canvasX: number, _canvasY: number): void => {
      if (isLassoSplineEditing()) {
        return;
      }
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
    handleSelectionDoubleClick,
    isSelectionToolActive,
    isCreatingSelection: isCreating,
    isMovingSelection: isMoving,
    effectiveLassoMode,
    commitSelectionCreationPath,
    restoreSelectionCreationPath,
  };
}
