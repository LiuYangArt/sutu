import { guardSelectionMutation } from '@/stores/canvasMutationGuard';
import { useEffect, type MutableRefObject } from 'react';
import { isStrokeTool, type ToolType } from '@/stores/tool';
import { isLineTool } from './shared';

interface UseCanvasStrokeLifecycleEffectsParams {
  currentTool: ToolType;
  previousLineToolRef: MutableRefObject<ToolType | null>;
  isDrawingRef: MutableRefObject<boolean>;
  pendingEndRef: MutableRefObject<boolean>;
  finishCurrentStroke: () => Promise<void>;
  finalizeFloatingSelectionSession?: (reason?: string) => void;
}

export function useCanvasStrokeLifecycleEffects({
  currentTool,
  previousLineToolRef,
  isDrawingRef,
  pendingEndRef,
  finishCurrentStroke,
  finalizeFloatingSelectionSession,
}: UseCanvasStrokeLifecycleEffectsParams): void {
  useEffect(() => {
    const prevTool = previousLineToolRef.current;
    const strokeRuntimeChanged =
      prevTool !== currentTool && (isStrokeTool(prevTool) || isStrokeTool(currentTool));
    if (
      isDrawingRef.current &&
      ((isLineTool(prevTool) && !isLineTool(currentTool)) || strokeRuntimeChanged)
    ) {
      void finishCurrentStroke();
    }
    previousLineToolRef.current = currentTool;
  }, [currentTool, finishCurrentStroke, isDrawingRef, previousLineToolRef]);

  useEffect(() => {
    const win = window as Window & {
      __prepareCanvasSnapshot?: () => Promise<void>;
    };
    win.__prepareCanvasSnapshot = async () => {
      guardSelectionMutation('prepare-canvas-snapshot');
      finalizeFloatingSelectionSession?.('prepare-canvas-snapshot');
      await finishCurrentStroke();
      for (let frame = 0; frame < 60; frame += 1) {
        if (!isDrawingRef.current && !pendingEndRef.current) {
          return;
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      throw new Error('[canvas] Timed out while waiting for active stroke to settle');
    };
    return () => {
      delete win.__prepareCanvasSnapshot;
    };
  }, [finalizeFloatingSelectionSession, finishCurrentStroke, isDrawingRef, pendingEndRef]);
}
