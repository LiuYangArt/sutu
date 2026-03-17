import { useCallback } from 'react';
import { flushSync } from 'react-dom';
import type { SelectionMode, SelectionSnapshot, SelectionPoint } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';
import { useSelectionHandler } from '../useSelectionHandler';

interface UseCanvasSelectionToolRuntimeParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  scale: number;
  selectionAutoFillEnabled: boolean;
  selectionAutoFillOpacity: number;
  brushColor: string;
  applySelectionAutoFillToActiveLayer: (params: {
    color: string;
    opacity: number;
    selectionBefore: SelectionSnapshot;
    selectionAfter: SelectionSnapshot;
    beforeComposite?: () => void;
  }) => Promise<boolean>;
  onBeforeSelectionMutation: () => void;
  clearPendingSelectionAutoFillPreview: () => void;
  latchPendingSelectionAutoFillPreview: (path: SelectionPoint[]) => void;
}

export function useCanvasSelectionToolRuntime({
  activeLayerId,
  currentTool,
  scale,
  selectionAutoFillEnabled,
  selectionAutoFillOpacity,
  brushColor,
  applySelectionAutoFillToActiveLayer,
  onBeforeSelectionMutation,
  clearPendingSelectionAutoFillPreview,
  latchPendingSelectionAutoFillPreview,
}: UseCanvasSelectionToolRuntimeParams) {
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

  return useSelectionHandler({
    currentTool,
    scale,
    onBeforeSelectionMutation,
    onSelectionCommitStart: selectionAutoFillEnabled
      ? ({ path }) => {
          latchPendingSelectionAutoFillPreview(path);
        }
      : undefined,
    onSelectionCommitted: selectionAutoFillEnabled ? handleSelectionCommitted : undefined,
  });
}
