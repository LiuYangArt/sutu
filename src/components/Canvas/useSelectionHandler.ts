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
import { ToolType } from '@/stores/tool';
import {
  createSelectionPoint,
  deriveSelectionMode,
  shiftMarqueePreview,
} from './selectionMarqueeUtils';

interface UseSelectionHandlerProps {
  currentTool: ToolType;
  scale: number;
  onBeforeSelectionMutation?: () => void;
  onSelectionCommitStart?: (payload: { path: SelectionPoint[]; mode: SelectionMode }) => void;
  onSelectionCommitted?: (payload: {
    before: SelectionSnapshot;
    after: SelectionSnapshot;
    mode: SelectionMode;
  }) => boolean | Promise<boolean>;
}

function isSelectionTool(tool: ToolType): boolean {
  return tool === 'select' || tool === 'lasso';
}

function isAltKey(code: string): boolean {
  return code === 'AltLeft' || code === 'AltRight';
}

interface SelectionHandlerResult {
  /** Handle pointer down for selection tools. Returns true if handled. */
  handleSelectionPointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;

  /** Handle pointer move for selection tools */
  handleSelectionPointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;

  /** Handle pointer up for selection tools */
  handleSelectionPointerUp: (canvasX: number, canvasY: number) => void;

  /** Handle double click for polygonal lasso completion */
  handleSelectionDoubleClick: (canvasX: number, canvasY: number) => void;

  /** Check if selection tool is active */
  isSelectionToolActive: boolean;

  /** Check if currently creating a selection */
  isCreatingSelection: boolean;

  /** Check if currently moving a selection */
  isMovingSelection: boolean;

  /** Current effective lasso mode (considering Alt key) */
  effectiveLassoMode: 'freehand' | 'polygonal';
}

/**
 * Hook to handle selection tool interactions (rect select + lasso)
 *
 * Lasso tool behavior (Photoshop-style):
 * - Default: freehand mode (drag to draw selection path)
 * - Hold Alt during selection: switch to polygonal mode (click to add vertices)
 * - Release Alt: return to freehand mode
 * - This allows mixing both modes in a single selection
 * - When Alt is pressed during freehand drawing, automatically anchor a point
 */
export function useSelectionHandler({
  currentTool,
  onBeforeSelectionMutation,
  onSelectionCommitStart,
  onSelectionCommitted,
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
  // Track if actual dragging happened (for click-to-deselect logic)
  const hasDraggedRef = useRef(false);
  // Track if we started on existing selection (for click-to-deselect)
  const startedOnSelectionRef = useRef(false);

  const selectionHistoryBeforeRef = useRef<SelectionSnapshot | null>(null);

  // Track drag in polygonal mode to switch back to freehand
  const polygonalDragStartRef = useRef<SelectionPoint | null>(null);
  const isAltDragFreehandRef = useRef(false);
  const DRAG_THRESHOLD = 5; // pixels

  // Track if mouse is currently pressed (for Alt release handling)
  const isMouseDownRef = useRef(false);

  // Track Alt key state for real-time mode switching during selection
  const [altPressed, setAltPressed] = useState(false);
  // Remove unused state to satisfy linter, logic uses refs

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

  const resetGestureRefs = useCallback(function resetGestureRefs(): void {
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
  }, []);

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

  const commitCreationIfNeeded = useCallback(
    function commitCreationIfNeeded(): void {
      const state = useSelectionStore.getState();
      const isCreatingSelection = isSelectingRef.current || state.isCreating;
      if (!isCreatingSelection) return;

      const before = selectionHistoryBeforeRef.current;
      const mode = state.selectionMode;
      const pathSnapshot = state.creationPoints.map((point) => ({ ...point }));
      const { width, height } = useDocumentStore.getState();
      if (pathSnapshot.length >= 3) {
        onSelectionCommitStart?.({
          path: pathSnapshot,
          mode,
        });
      }
      setLassoMode(isPurePolygonalRef.current ? 'polygonal' : 'freehand');
      commitSelection(width, height);
      const selectionMaskBuildId = useSelectionStore.getState().selectionMaskBuildId;
      selectionHistoryBeforeRef.current = null;
      if (before) {
        void finalizeCommittedCreationMutation(before, mode, selectionMaskBuildId);
      }
      resetGestureRefs();
    },
    [
      commitSelection,
      finalizeCommittedCreationMutation,
      onSelectionCommitStart,
      resetGestureRefs,
      setLassoMode,
    ]
  );

  const resetModifierState = useCallback(function resetModifierState(): void {
    prevAltRef.current = false;
    altPressedRef.current = false;
    setAltPressed(false);
    shiftPressedRef.current = false;
    ctrlPressedRef.current = false;
    spacePressedRef.current = false;
  }, []);

  // Listen for Alt key changes globally
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        resetGestureRefs();
        return;
      }

      if (isAltKey(e.code)) {
        const tool = currentToolRef.current;
        // 选区工具下阻止 Alt 默认行为，避免 Windows 抢占菜单焦点。
        if (isSelectionTool(tool)) {
          e.preventDefault();
        }
        // When Alt is pressed during lasso selection, anchor current position
        if (
          tool === 'lasso' &&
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
      if (isAltKey(e.code)) {
        const tool = currentToolRef.current;
        if (isSelectionTool(tool)) {
          e.preventDefault();
        }
        // When releasing Alt during lasso selection:
        if (tool === 'lasso' && isSelectingRef.current && prevAltRef.current) {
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
  }, [addCreationPoint, commitCreationIfNeeded, resetGestureRefs, resetModifierState]);

  const isSelectionToolActive = isSelectionTool(currentTool);

  useEffect(() => {
    const prevTool = previousToolRef.current;
    const wasSelectionTool = isSelectionTool(prevTool);
    const isSelectionToolNow = isSelectionTool(currentTool);
    if (wasSelectionTool && !isSelectionToolNow) {
      commitCreationIfNeeded();
    }
    previousToolRef.current = currentTool;
  }, [commitCreationIfNeeded, currentTool]);

  // Effective lasso mode: Alt pressed = polygonal, otherwise freehand
  const effectiveLassoMode = altPressed ? 'polygonal' : 'freehand';

  const handleSelectionPointerDown = useCallback(
    (canvasX: number, canvasY: number, e: PointerEvent | React.PointerEvent): boolean => {
      if (!isSelectionToolActive) return false;

      // Track mouse down state for Alt release handling
      isMouseDownRef.current = true;
      const isAltPressed = e.altKey;
      const point = createSelectionPoint(canvasX, canvasY, isAltPressed ? 'polygonal' : 'freehand');

      // Reset drag tracking
      hasDraggedRef.current = false;
      startedOnSelectionRef.current = false;

      // Case 1: Continue existing polygonal lasso creation
      if (currentTool === 'lasso' && isAltPressed && isCreating) {
        lastPointRef.current = point;
        polygonalDragStartRef.current = point;
        isAltDragFreehandRef.current = false;
        return true;
      }

      // Case 3: Start New Selection (or Boolean Operation)
      // Check if starting new selection vs interacting with existing one (Move/Deselect)
      // ... logic simplified via guard clause below ...

      // Check shift/ctrl/boolean op
      const isShift = shiftPressedRef.current || e.shiftKey;
      const isCtrl = ctrlPressedRef.current || e.ctrlKey;
      const isBooleanOp = isShift || isCtrl;

      // Case 2: Handle interaction with existing selection (Move or Deselect)
      // Only applies if NOT performing a boolean operation (add/subtract)
      if (hasSelection && !isBooleanOp) {
        // Special case: Alt+Click with Lasso on existing selection starts new polygonal selection
        const isLassoPolygonalStart = currentTool === 'lasso' && isAltPressed;

        if (!isLassoPolygonalStart) {
          startedOnSelectionRef.current = true;

          if (isPointInSelection(canvasX, canvasY)) {
            // Clicked inside selection -> Start Move
            captureBeforeIfNeeded();
            beginMove(point);
            return true;
          }

          // Clicked outside selection -> Deselect and Continue to Start New Selection
          captureBeforeIfNeeded();
          deselectAll();
          startedOnSelectionRef.current = false;
        } else {
          // Lasso Polygonal Start -> Deselect and Continue
          captureBeforeIfNeeded();
          deselectAll();
          startedOnSelectionRef.current = false;
        }
      }

      // Case 3: Start New Selection
      captureBeforeIfNeeded();
      startPointRef.current = point;
      lastPointRef.current = point;
      marqueeResizePointRef.current = point;
      isSelectingRef.current = true;

      // Initialize pure polygonal tracking for new selection
      // If valid start with Alt (polygonal mode), it's purely polygonal so far
      // If freehand start, it's NOT purely polygonal (unless just one point, but user will drag)
      isPurePolygonalRef.current = isAltPressed;

      // Determine selection mode
      const mode = deriveSelectionMode(isShift, isCtrl);

      setSelectionMode(mode);
      beginSelection(point);
      isAltDragFreehandRef.current = false;

      return true;
    },
    [
      isSelectionToolActive,
      currentTool,
      isCreating,
      hasSelection,
      beginSelection,
      isPointInSelection,
      beginMove,
      deselectAll,
      captureBeforeIfNeeded,
      setSelectionMode,
    ]
  );

  const handleSelectionPointerMove = useCallback(
    (canvasX: number, canvasY: number, _e: PointerEvent | React.PointerEvent): void => {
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
      } else if (currentTool === 'lasso') {
        // Lasso tool: mode depends on Alt key state
        // Use ref for immediate access (React state updates are async)
        const isAltMode = altPressedRef.current;
        if (isAltMode) {
          // Polygonal mode behavior
          if (isMouseDownRef.current) {
            if (isAltDragFreehandRef.current) {
              addCreationPoint({ ...point, type: 'freehand' });
              isPurePolygonalRef.current = false;
              return;
            }
            // Mouse is pressed - detect drag to switch back to freehand
            if (!polygonalDragStartRef.current) {
              polygonalDragStartRef.current = point;
            } else {
              const dx = point.x - polygonalDragStartRef.current.x;
              const dy = point.y - polygonalDragStartRef.current.y;
              const distance = Math.sqrt(dx * dx + dy * dy);

              if (distance > DRAG_THRESHOLD) {
                // Switch to freehand: add anchor point and start drawing
                if (polygonalDragStartRef.current) {
                  addCreationPoint({ ...polygonalDragStartRef.current, type: 'polygonal' });
                }
                addCreationPoint({ ...point, type: 'freehand' });
                polygonalDragStartRef.current = null;
                isAltDragFreehandRef.current = true;

                // User dragged, so it's no longer purely polygonal
                isPurePolygonalRef.current = false;
              }
            }
          } else {
            // Mouse is not pressed - update preview line to follow cursor
            updatePreviewPoint(point);
            polygonalDragStartRef.current = null; // Reset drag tracking
            isAltDragFreehandRef.current = false;
          }
        } else {
          // Freehand mode: accumulate points continuously
          polygonalDragStartRef.current = null; // Reset drag tracking
          isAltDragFreehandRef.current = false;
          updatePreviewPoint(null); // Clear preview point
          addCreationPoint({ ...point, type: 'freehand' });

          // User is freehand drawing, so it's not purely polygonal
          isPurePolygonalRef.current = false;
        }
      }
    },
    [currentTool, isMoving, updateMove, updateCreationRect, addCreationPoint, updatePreviewPoint]
  );

  const handleSelectionPointerUp = useCallback(
    (canvasX: number, canvasY: number): void => {
      // Always reset mouse down state
      isMouseDownRef.current = false;
      isAltDragFreehandRef.current = false;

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
      marqueeResizePointRef.current = point;

      // For lasso tool in polygonal mode (Alt pressed), don't commit yet
      // User needs to release Alt to finish (handled in handleKeyUp)
      if (currentTool === 'lasso' && altPressed) {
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
      isMoving,
      addCreationPoint,
      commitMove,
      deselectAll,
      captureBeforeIfNeeded,
      finalizeHistoryIfChanged,
      commitCreationIfNeeded,
    ]
  );

  const handleSelectionDoubleClick = useCallback(
    (_canvasX: number, _canvasY: number): void => {
      // Double-click completes lasso selection (works in both modes)
      if (currentTool === 'lasso' && isCreating) {
        commitCreationIfNeeded();
      }
    },
    [commitCreationIfNeeded, currentTool, isCreating]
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
  };
}
