import { invalidateDocumentDevice } from '@/document/transactions';
import { useCallback, useEffect, useState, type MutableRefObject } from 'react';
import { registerCanvasMutationGuard } from '@/stores/canvasMutationGuard';
import { useSelectionStore, type SelectionPoint } from '@/stores/selection';
import { prewarmSelectionMaskWorker } from '@/stores/selectionMaskOperations';
import type { PendingSelectionAutoFillPreview } from './shared';

interface UseCanvasSelectionRuntimeParams {
  hasFloatingSelectionSessionRef: MutableRefObject<() => boolean>;
  finalizeFloatingSelectionSessionRef: MutableRefObject<(reason?: string) => void>;
  selectionAutoFillEnabled: boolean;
  brushColor: string;
}

export function useCanvasSelectionRuntime({
  hasFloatingSelectionSessionRef,
  finalizeFloatingSelectionSessionRef,
  selectionAutoFillEnabled,
  brushColor,
}: UseCanvasSelectionRuntimeParams) {
  const [pendingSelectionAutoFillPreview, setPendingSelectionAutoFillPreview] =
    useState<PendingSelectionAutoFillPreview | null>(null);

  const finalizeFloatingSessionIfNeeded = useCallback(
    (reason: string): void => {
      if (!hasFloatingSelectionSessionRef.current()) return;
      finalizeFloatingSelectionSessionRef.current(reason);
    },
    [finalizeFloatingSelectionSessionRef, hasFloatingSelectionSessionRef]
  );

  const onBeforeCanvasMutation = useCallback(
    (reason = 'canvas-mutation') => {
      finalizeFloatingSessionIfNeeded(reason);
    },
    [finalizeFloatingSessionIfNeeded]
  );

  const onBeforeLayerMutation = useCallback(
    (reason = 'layer-mutation') => {
      finalizeFloatingSessionIfNeeded(reason);
    },
    [finalizeFloatingSessionIfNeeded]
  );

  const onBeforeSelectionMutation = useCallback(
    (reason = 'selection-mutation') => {
      finalizeFloatingSessionIfNeeded(reason);
    },
    [finalizeFloatingSessionIfNeeded]
  );

  useEffect(() => {
    window.__canvasBeforeSelectionMutation = onBeforeSelectionMutation;
    window.__canvasBeforeLayerMutation = onBeforeLayerMutation;
    return () => {
      delete window.__canvasBeforeSelectionMutation;
      delete window.__canvasBeforeLayerMutation;
    };
  }, [onBeforeLayerMutation, onBeforeSelectionMutation]);

  useEffect(() => {
    return registerCanvasMutationGuard((_kind, reason) => {
      finalizeFloatingSessionIfNeeded(reason);
    });
  }, [finalizeFloatingSessionIfNeeded]);

  useEffect(() => {
    const handleWindowBlur = () => onBeforeCanvasMutation('window-blur');
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        onBeforeCanvasMutation('visibility-hidden');
      }
    };
    const handleGpuDeviceLost = () => {
      invalidateDocumentDevice();
      onBeforeCanvasMutation('gpu-device-lost');
    };

    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('sutu:gpu-device-lost', handleGpuDeviceLost);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('sutu:gpu-device-lost', handleGpuDeviceLost);
    };
  }, [onBeforeCanvasMutation]);

  const clearPendingSelectionAutoFillPreview = useCallback(() => {
    setPendingSelectionAutoFillPreview(null);
  }, []);

  const latchPendingSelectionAutoFillPreview = useCallback(
    (path: SelectionPoint[]): void => {
      if (!selectionAutoFillEnabled) return;
      setPendingSelectionAutoFillPreview({
        path: path.map((point) => ({ ...point })),
        color: brushColor,
        startedAt: performance.now(),
      });
    },
    [brushColor, selectionAutoFillEnabled]
  );

  useEffect(() => {
    if (typeof Worker === 'undefined') return;
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => prewarmSelectionMaskWorker(), {
        timeout: 1500,
      });
      return () => window.cancelIdleCallback(idleId);
    }
    const timer = window.setTimeout(() => prewarmSelectionMaskWorker(), 200);
    return () => window.clearTimeout(timer);
  }, []);

  const selectAll = useSelectionStore((state) => state.selectAll);
  const deselectAll = useSelectionStore((state) => state.deselectAll);
  const cancelSelection = useSelectionStore((state) => state.cancelSelection);
  const hasSelection = useSelectionStore((state) => state.hasSelection);
  const isCreatingSelection = useSelectionStore((state) => state.isCreating);
  const isSelectionMoving = useSelectionStore((state) => state.isMoving);
  const selectionMaskPending = useSelectionStore((state) => state.selectionMaskPending);

  return {
    pendingSelectionAutoFillPreview,
    onBeforeCanvasMutation,
    onBeforeSelectionMutation,
    onBeforeLayerMutation,
    clearPendingSelectionAutoFillPreview,
    latchPendingSelectionAutoFillPreview,
    selectAll,
    deselectAll,
    cancelSelection,
    hasSelection,
    isCreatingSelection,
    isSelectionMoving,
    selectionMaskPending,
  };
}
