import { useCallback, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { SelectionMode, SelectionSnapshot, SelectionPoint } from '@/stores/selection';
import type { DocumentKind } from '@/stores/document';
import type { SkysphereCamera, SkysphereViewMode } from '@/stores/viewport';
import type { ToolType } from '@/stores/tool';
import { useSelectionHandler } from '../useSelectionHandler';
import type { BrushRenderConfig } from '../useBrushRenderer';
import type { LastStrokeSplineSeed } from '../splineStroke/types';
import { useCanvasLassoSplineSession } from '../splineStroke/useCanvasLassoSplineSession';
import type { LassoTextureLifecycleCallbacks } from '../selectionHandlerTypes';

interface UseCanvasSelectionToolRuntimeParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  documentKind: DocumentKind;
  skysphereViewMode: SkysphereViewMode;
  skysphereCamera: SkysphereCamera;
  width: number;
  height: number;
  scale: number;
  displayScale: number;
  offsetX: number;
  offsetY: number;
  splineHoldDurationMs: number;
  lassoCommitLabel: string;
  lassoCancelLabel: string;
  lassoCircleLabel: string;
  lassoPolygonLabel: string;
  lassoToStrokeLabel: string;
  suspendAutoCommitForTemporaryEyedropper?: boolean;
  selectionAutoFillEnabled: boolean;
  selectionAutoFillOpacity: number;
  brushColor: string;
  getBrushConfig: () => BrushRenderConfig;
  switchToBrushTool: () => void;
  startStrokeSplineSessionFromSeed?: (seed: LastStrokeSplineSeed) => Promise<boolean> | boolean;
  applySelectionAutoFillToActiveLayer: (params: {
    color: string;
    opacity: number;
    selectionBefore: SelectionSnapshot;
    selectionAfter: SelectionSnapshot;
    beforeComposite?: () => void;
  }) => Promise<boolean>;
  onBeforeSelectionMutation: () => void;
  cancelSelectionCreation: () => void;
  clearPendingSelectionAutoFillPreview: () => void;
  latchPendingSelectionAutoFillPreview: (path: SelectionPoint[]) => void;
  lassoTextureLifecycle?: LassoTextureLifecycleCallbacks;
}

export function useCanvasSelectionToolRuntime({
  activeLayerId,
  currentTool,
  documentKind,
  skysphereViewMode,
  skysphereCamera,
  width,
  height,
  scale,
  displayScale,
  offsetX,
  offsetY,
  splineHoldDurationMs,
  lassoCommitLabel,
  lassoCancelLabel,
  lassoCircleLabel,
  lassoPolygonLabel,
  lassoToStrokeLabel,
  suspendAutoCommitForTemporaryEyedropper = false,
  selectionAutoFillEnabled,
  selectionAutoFillOpacity,
  brushColor,
  getBrushConfig,
  switchToBrushTool,
  startStrokeSplineSessionFromSeed,
  applySelectionAutoFillToActiveLayer,
  onBeforeSelectionMutation,
  cancelSelectionCreation,
  clearPendingSelectionAutoFillPreview,
  latchPendingSelectionAutoFillPreview,
  lassoTextureLifecycle,
}: UseCanvasSelectionToolRuntimeParams) {
  const lassoSplineSessionStartRef = useRef<(path: SelectionPoint[]) => Promise<boolean>>(
    async () => false
  );
  const lassoSplineEditingActiveRef = useRef<() => boolean>(() => false);

  const handleSelectionCommitted = useCallback(
    async ({
      before,
      after,
      mode: _mode,
    }: {
      before: SelectionSnapshot;
      after: SelectionSnapshot;
      mode: SelectionMode;
    }): Promise<boolean> => {
      if (!selectionAutoFillEnabled) return false;
      try {
        const applied = await applySelectionAutoFillToActiveLayer({
          color: brushColor,
          opacity: selectionAutoFillOpacity,
          selectionBefore: before,
          selectionAfter: after,
          beforeComposite: () => {
            flushSync(() => {
              clearPendingSelectionAutoFillPreview();
            });
          },
        });
        if (!applied) {
          console.error('[GPU_SELECTION_FILL_FAILED]', {
            layerId: activeLayerId,
            reason: 'auto-fill returned false',
          });
        }
        return applied;
      } finally {
        clearPendingSelectionAutoFillPreview();
      }
    },
    [
      activeLayerId,
      applySelectionAutoFillToActiveLayer,
      brushColor,
      clearPendingSelectionAutoFillPreview,
      selectionAutoFillEnabled,
      selectionAutoFillOpacity,
    ]
  );

  const selectionHandler = useSelectionHandler({
    currentTool,
    scale,
    splineHoldDurationMs,
    startLassoSplineSession: (path) => lassoSplineSessionStartRef.current(path),
    isLassoSplineEditingActive: () => lassoSplineEditingActiveRef.current(),
    onBeforeSelectionMutation,
    lassoTextureLayerId: lassoTextureLifecycle ? activeLayerId : null,
    lassoTextureLifecycle,
    onSelectionCommitStart: selectionAutoFillEnabled
      ? ({ path }) => {
          latchPendingSelectionAutoFillPreview(path);
        }
      : undefined,
    onSelectionCommitted: selectionAutoFillEnabled ? handleSelectionCommitted : undefined,
    skysphereSelectionContext: {
      enabled: documentKind === 'skysphere' && skysphereViewMode === 'sphere',
      angles: skysphereCamera,
      width,
      height,
    },
  });

  const lassoSplineSession = useCanvasLassoSplineSession({
    activeLayerId,
    currentTool,
    displayScale,
    offsetX,
    offsetY,
    commitLabel: lassoCommitLabel,
    cancelLabel: lassoCancelLabel,
    circleLabel: lassoCircleLabel,
    polygonLabel: lassoPolygonLabel,
    toStrokeLabel: lassoToStrokeLabel,
    suspendAutoCommitForTemporaryEyedropper,
    getBrushConfig,
    commitSelectionPath: selectionHandler.commitSelectionCreationPath,
    restoreCreationPath: selectionHandler.restoreSelectionCreationPath,
    cancelCreationPath: () => {
      clearPendingSelectionAutoFillPreview();
      cancelSelectionCreation();
    },
    switchToBrushTool,
    startStrokeSplineSessionFromSeed,
  });

  lassoSplineSessionStartRef.current = lassoSplineSession.startSessionFromCreation;
  lassoSplineEditingActiveRef.current = lassoSplineSession.isEditingActive;

  return {
    ...selectionHandler,
    lassoSplineOverlay: lassoSplineSession.overlay,
    canUndoLassoSplineSession: lassoSplineSession.canLocalUndo,
    canRedoLassoSplineSession: lassoSplineSession.canLocalRedo,
    lassoSplineHoverHandle: lassoSplineSession.hoverHandle,
    undoLassoSplineSession: lassoSplineSession.undoLocal,
    redoLassoSplineSession: lassoSplineSession.redoLocal,
    isLassoSplineEditingActive: lassoSplineSession.isEditingActive,
  };
}
