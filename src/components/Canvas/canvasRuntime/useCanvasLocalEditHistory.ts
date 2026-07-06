import { useEffect, type MutableRefObject } from 'react';

interface LocalEditHistoryFreeTransform {
  isActive: boolean;
  handleLocalUndo: () => boolean;
  handleLocalRedo: () => boolean;
}

interface UseCanvasLocalEditHistoryParams {
  localUndoRef: MutableRefObject<() => boolean>;
  localRedoRef: MutableRefObject<() => boolean>;
  isLassoSplineEditingActive: () => boolean;
  canUndoLassoSplineSession: boolean;
  canRedoLassoSplineSession: boolean;
  undoLassoSplineSession: () => boolean;
  redoLassoSplineSession: () => boolean;
  isLastStrokeSplineEditingActive: () => boolean;
  canRedoLastStrokeSplineSession: boolean;
  undoLastStrokeSplineSession: () => boolean;
  redoLastStrokeSplineSession: () => boolean;
  freeTransform: LocalEditHistoryFreeTransform;
}

export function useCanvasLocalEditHistory({
  localUndoRef,
  localRedoRef,
  isLassoSplineEditingActive,
  canUndoLassoSplineSession,
  canRedoLassoSplineSession,
  undoLassoSplineSession,
  redoLassoSplineSession,
  isLastStrokeSplineEditingActive,
  canRedoLastStrokeSplineSession,
  undoLastStrokeSplineSession,
  redoLastStrokeSplineSession,
  freeTransform,
}: UseCanvasLocalEditHistoryParams): void {
  useEffect(() => {
    localUndoRef.current = () => {
      if (isLassoSplineEditingActive() && canUndoLassoSplineSession) {
        return undoLassoSplineSession();
      }
      if (isLastStrokeSplineEditingActive()) {
        return undoLastStrokeSplineSession();
      }
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalUndo();
    };
    localRedoRef.current = () => {
      if (isLassoSplineEditingActive() && canRedoLassoSplineSession) {
        return redoLassoSplineSession();
      }
      if (isLastStrokeSplineEditingActive() && canRedoLastStrokeSplineSession) {
        return redoLastStrokeSplineSession();
      }
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalRedo();
    };
  }, [
    canRedoLassoSplineSession,
    canRedoLastStrokeSplineSession,
    canUndoLassoSplineSession,
    freeTransform,
    isLassoSplineEditingActive,
    isLastStrokeSplineEditingActive,
    localRedoRef,
    localUndoRef,
    redoLassoSplineSession,
    redoLastStrokeSplineSession,
    undoLassoSplineSession,
    undoLastStrokeSplineSession,
  ]);
}
