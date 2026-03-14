import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ToolType } from '@/stores/tool';
import type { TransformHandleKind } from '../transformMath';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { StrokeSplineOverlay } from '../StrokeSplineOverlay';
import { useLastStrokeSplineSession } from './useLastStrokeSplineSession';
import type { LastStrokeCapture } from './types';

interface UseCanvasSplineSessionParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  abortCurrentStroke: () => Promise<void>;
  renderSyntheticStrokePreview: (
    points: Parameters<
      Parameters<typeof useLastStrokeSplineSession>[0]['renderSyntheticStrokePreview']
    >[0],
    brushSnapshot: BrushRenderConfig
  ) => Promise<void>;
  applySyntheticStroke: (
    points: Parameters<Parameters<typeof useLastStrokeSplineSession>[0]['applySyntheticStroke']>[0],
    brushSnapshot: BrushRenderConfig
  ) => Promise<void>;
  onApplyFailed?: (error: unknown) => void;
  displayScale: number;
  offsetX: number;
  offsetY: number;
  commitLabel: string;
  cancelLabel: string;
  closedLabel: string;
  brushConfigCommitRevision: number;
  getBrushConfig: () => BrushRenderConfig;
}

interface UseCanvasSplineSessionResult {
  overlay: ReactNode;
  state: ReturnType<typeof useLastStrokeSplineSession>['state'];
  canLocalUndo: boolean;
  canLocalRedo: boolean;
  hoverHandle: TransformHandleKind;
  startSessionFromCapture: (capture: LastStrokeCapture) => Promise<boolean>;
  undoLocal: () => boolean;
  redoLocal: () => boolean;
  isEditingActive: () => boolean;
}

export function useCanvasSplineSession({
  activeLayerId,
  currentTool,
  abortCurrentStroke,
  renderSyntheticStrokePreview,
  applySyntheticStroke,
  onApplyFailed,
  displayScale,
  offsetX,
  offsetY,
  commitLabel,
  cancelLabel,
  closedLabel,
  brushConfigCommitRevision,
  getBrushConfig,
}: UseCanvasSplineSessionParams): UseCanvasSplineSessionResult {
  const [hoverHandle, setHoverHandle] = useState<TransformHandleKind>('none');
  const getBrushConfigRef = useRef(getBrushConfig);
  const syncRenderBrushSnapshotRef = useRef<
    ReturnType<typeof useLastStrokeSplineSession>['syncRenderBrushSnapshot']
  >(() => false);
  const editingSessionRevisionRef = useRef<{
    sessionId: number;
    lastAppliedRevision: number | null;
    wasEditing: boolean;
  }>({
    sessionId: 0,
    lastAppliedRevision: null,
    wasEditing: false,
  });
  const {
    state,
    canLocalUndo,
    canLocalRedo,
    startSessionFromCapture,
    cancelSession,
    commitSession,
    beginTransformDrag,
    updateTransformDrag,
    finishTransformDrag,
    syncRenderBrushSnapshot,
    moveAnchor,
    moveHandle,
    setClosed,
    finalizePendingEdit,
    undoLocal,
    redoLocal,
    isEditingActive,
  } = useLastStrokeSplineSession({
    activeLayerId,
    currentTool,
    abortCurrentStroke,
    renderSyntheticStrokePreview,
    applySyntheticStroke,
    onApplyFailed,
  });

  useEffect(() => {
    getBrushConfigRef.current = getBrushConfig;
  }, [getBrushConfig]);

  useEffect(() => {
    syncRenderBrushSnapshotRef.current = syncRenderBrushSnapshot;
  }, [syncRenderBrushSnapshot]);

  const editingActive = state.status === 'editing' || state.status === 'applying';

  useEffect(() => {
    if (!editingActive) {
      setHoverHandle((prev) => (prev === 'none' ? prev : 'none'));
    }
  }, [editingActive]);

  useEffect(() => {
    const revisionState = editingSessionRevisionRef.current;
    if (editingActive && !revisionState.wasEditing) {
      revisionState.sessionId += 1;
      revisionState.lastAppliedRevision = null;
    } else if (!editingActive) {
      revisionState.lastAppliedRevision = null;
    }
    revisionState.wasEditing = editingActive;
  }, [editingActive]);

  useEffect(() => {
    if (!editingActive) {
      return;
    }
    const revisionState = editingSessionRevisionRef.current;
    if (revisionState.lastAppliedRevision === brushConfigCommitRevision) {
      return;
    }
    revisionState.lastAppliedRevision = brushConfigCommitRevision;
    syncRenderBrushSnapshotRef.current(getBrushConfigRef.current());
  }, [brushConfigCommitRevision, editingActive]);

  const overlay = useMemo(() => {
    if (state.status === 'idle' || !state.spline) {
      return null;
    }
    return (
      <StrokeSplineOverlay
        spline={state.spline}
        frameBounds={state.frameBounds}
        status={state.status}
        scale={displayScale}
        offsetX={offsetX}
        offsetY={offsetY}
        commitLabel={commitLabel}
        cancelLabel={cancelLabel}
        closedLabel={closedLabel}
        onCommit={() => {
          void commitSession();
        }}
        onCancel={() => {
          void cancelSession('manual');
        }}
        onClosedChange={setClosed}
        onBeginTransformDrag={beginTransformDrag}
        onUpdateTransformDrag={updateTransformDrag}
        onFinishTransformDrag={finishTransformDrag}
        onMoveAnchor={moveAnchor}
        onMoveHandle={moveHandle}
        onEditComplete={finalizePendingEdit}
        onHoverHandleChange={setHoverHandle}
      />
    );
  }, [
    beginTransformDrag,
    cancelLabel,
    cancelSession,
    closedLabel,
    commitLabel,
    commitSession,
    displayScale,
    finalizePendingEdit,
    finishTransformDrag,
    moveAnchor,
    moveHandle,
    offsetX,
    offsetY,
    setHoverHandle,
    setClosed,
    state,
    updateTransformDrag,
  ]);

  return {
    overlay,
    state,
    canLocalUndo,
    canLocalRedo,
    hoverHandle,
    startSessionFromCapture,
    undoLocal,
    redoLocal,
    isEditingActive,
  };
}
