import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ToolType } from '@/stores/tool';
import type { TransformHandleKind } from '../transformMath';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { StrokeSplineOverlay } from '../StrokeSplineOverlay';
import { useLastStrokeSplineSession } from './useLastStrokeSplineSession';
import type { LastStrokeCapture, LastStrokeSplineSeed } from './types';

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
  circleLabel: string;
  polygonLabel: string;
  suspendAutoCommitForTemporaryEyedropper?: boolean;
  brushConfigCommitRevision: number;
  liveBrushSyncToken: string;
  getBrushConfig: () => BrushRenderConfig;
}

interface UseCanvasSplineSessionResult {
  overlay: ReactNode;
  state: ReturnType<typeof useLastStrokeSplineSession>['state'];
  canLocalUndo: boolean;
  canLocalRedo: boolean;
  hoverHandle: TransformHandleKind;
  startSessionFromCapture: (capture: LastStrokeCapture) => Promise<boolean>;
  startSessionFromSplineSeed: (seed: LastStrokeSplineSeed) => Promise<boolean>;
  undoLocal: () => boolean;
  redoLocal: () => boolean;
  isEditingActive: () => boolean;
}

interface EditingSessionBrushSyncState {
  lastAppliedRevision: number | null;
  lastAppliedLiveToken: string | null;
  wasEditing: boolean;
}

function createEditingSessionBrushSyncState(): EditingSessionBrushSyncState {
  return {
    lastAppliedRevision: null,
    lastAppliedLiveToken: null,
    wasEditing: false,
  };
}

function resetEditingSessionBrushSyncState(
  state: EditingSessionBrushSyncState
): EditingSessionBrushSyncState {
  state.lastAppliedRevision = null;
  state.lastAppliedLiveToken = null;
  return state;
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
  circleLabel,
  polygonLabel,
  suspendAutoCommitForTemporaryEyedropper = false,
  brushConfigCommitRevision,
  liveBrushSyncToken,
  getBrushConfig,
}: UseCanvasSplineSessionParams): UseCanvasSplineSessionResult {
  const [hoverHandle, setHoverHandle] = useState<TransformHandleKind>('none');
  const getBrushConfigRef = useRef(getBrushConfig);
  const syncRenderBrushSnapshotRef = useRef<
    ReturnType<typeof useLastStrokeSplineSession>['syncRenderBrushSnapshot']
  >(() => false);
  const editingSessionSyncRef = useRef<EditingSessionBrushSyncState>(
    createEditingSessionBrushSyncState()
  );
  const {
    state,
    canLocalUndo,
    canLocalRedo,
    startSessionFromCapture,
    startSessionFromSplineSeed,
    cancelSession,
    commitSession,
    beginTransformDrag,
    updateTransformDrag,
    finishTransformDrag,
    syncRenderBrushSnapshot,
    moveAnchor,
    moveHandle,
    setAnchorKind,
    deleteAnchor,
    setClosed,
    convertToCircle,
    convertToPolygon,
    beginPolygonDrag,
    updatePolygonDrag,
    finishPolygonDrag,
    finalizePendingEdit,
    undoLocal,
    redoLocal,
    isEditingActive,
    isCircleMode,
    isPolygonMode,
    canConvertToCircle,
  } = useLastStrokeSplineSession({
    activeLayerId,
    currentTool,
    suspendAutoCommitForTemporaryEyedropper,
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
  const canSyncBrushConfigToSplineSession =
    editingActive && !!state.capture && currentTool === state.capture.tool;

  useEffect(() => {
    if (!editingActive) {
      setHoverHandle((prev) => (prev === 'none' ? prev : 'none'));
    }
  }, [editingActive]);

  useEffect(() => {
    const syncState = editingSessionSyncRef.current;
    if (editingActive && !syncState.wasEditing) {
      resetEditingSessionBrushSyncState(syncState);
    } else if (!editingActive) {
      resetEditingSessionBrushSyncState(syncState);
    }
    syncState.wasEditing = editingActive;
  }, [editingActive]);

  useEffect(() => {
    if (!canSyncBrushConfigToSplineSession) {
      return;
    }
    const syncState = editingSessionSyncRef.current;
    const revisionChanged = syncState.lastAppliedRevision !== brushConfigCommitRevision;
    const liveTokenChanged = syncState.lastAppliedLiveToken !== liveBrushSyncToken;
    if (!revisionChanged && !liveTokenChanged) {
      return;
    }
    syncState.lastAppliedRevision = brushConfigCommitRevision;
    syncState.lastAppliedLiveToken = liveBrushSyncToken;
    syncRenderBrushSnapshotRef.current(getBrushConfigRef.current());
  }, [brushConfigCommitRevision, canSyncBrushConfigToSplineSession, liveBrushSyncToken]);

  const overlay = useMemo(() => {
    if (state.status === 'idle' || !state.spline) {
      return null;
    }

    const circleAction = canConvertToCircle
      ? (perfectCircle: boolean) => {
          convertToCircle(perfectCircle);
        }
      : undefined;
    const resolvedPolygonLabel = canConvertToCircle ? polygonLabel : undefined;
    const polygonAction = canConvertToCircle
      ? (regular: boolean) => {
          convertToPolygon(state.polygonSides, regular, true);
        }
      : undefined;
    const polygonDragStart = canConvertToCircle ? beginPolygonDrag : undefined;
    const polygonDragUpdate = canConvertToCircle
      ? (deltaX: number, regular: boolean) => {
          updatePolygonDrag(deltaX, regular);
        }
      : undefined;
    const polygonDragFinish = canConvertToCircle ? finishPolygonDrag : undefined;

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
        circleLabel={circleLabel}
        isCircleMode={isCircleMode}
        isPolygonMode={isPolygonMode}
        canConvertToCircle={canConvertToCircle}
        lockClosedToggle={isCircleMode || isPolygonMode}
        onCommit={() => {
          void commitSession();
        }}
        onCancel={() => {
          void cancelSession('manual');
        }}
        onClosedChange={setClosed}
        onCircleModeChange={() => {}}
        onCircleAction={circleAction}
        polygonLabel={resolvedPolygonLabel}
        onPolygonAction={polygonAction}
        onBeginPolygonDrag={polygonDragStart}
        onUpdatePolygonDrag={polygonDragUpdate}
        onFinishPolygonDrag={polygonDragFinish}
        onBeginTransformDrag={beginTransformDrag}
        onUpdateTransformDrag={updateTransformDrag}
        onFinishTransformDrag={finishTransformDrag}
        onMoveAnchor={moveAnchor}
        onMoveHandle={moveHandle}
        onSetAnchorKind={setAnchorKind}
        onDeleteAnchor={deleteAnchor}
        onEditComplete={finalizePendingEdit}
        onHoverHandleChange={setHoverHandle}
      />
    );
  }, [
    beginTransformDrag,
    cancelLabel,
    cancelSession,
    closedLabel,
    circleLabel,
    canConvertToCircle,
    beginPolygonDrag,
    commitLabel,
    commitSession,
    convertToCircle,
    convertToPolygon,
    displayScale,
    finalizePendingEdit,
    finishPolygonDrag,
    finishTransformDrag,
    isCircleMode,
    isPolygonMode,
    moveAnchor,
    moveHandle,
    setAnchorKind,
    deleteAnchor,
    offsetX,
    offsetY,
    polygonLabel,
    setHoverHandle,
    setClosed,
    state,
    updatePolygonDrag,
    updateTransformDrag,
  ]);

  return {
    overlay,
    state,
    canLocalUndo,
    canLocalRedo,
    hoverHandle,
    startSessionFromCapture,
    startSessionFromSplineSeed,
    undoLocal,
    redoLocal,
    isEditingActive,
  };
}
