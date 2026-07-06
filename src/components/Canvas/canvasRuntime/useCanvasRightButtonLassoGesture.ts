import { useCallback, type RefObject } from 'react';
import type React from 'react';
import type { ToolType } from '@/stores/tool';
import { clientToCanvasPoint } from '../canvasGeometry';
import type { TemporaryLassoMode } from '../selectionHandlerTypes';

interface CanvasPoint {
  x: number;
  y: number;
}

interface UseCanvasRightButtonLassoGestureParams {
  currentTool: ToolType;
  previousToolRef: RefObject<ToolType | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  beginTemporaryLasso: (
    canvasX: number,
    canvasY: number,
    mode: TemporaryLassoMode,
    event: React.PointerEvent<HTMLDivElement>
  ) => boolean;
  moveTemporaryLasso: (
    canvasX: number,
    canvasY: number,
    event: React.PointerEvent<HTMLDivElement>
  ) => void;
  endTemporaryLasso: (canvasX: number, canvasY: number) => void;
  cancelTemporaryLasso: () => void;
}

export function useCanvasRightButtonLassoGesture({
  currentTool,
  previousToolRef,
  canvasRef,
  beginTemporaryLasso,
  moveTemporaryLasso,
  endTemporaryLasso,
  cancelTemporaryLasso,
}: UseCanvasRightButtonLassoGestureParams) {
  const resolveTemporaryLassoMode = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): TemporaryLassoMode | null => {
      const previousTool = previousToolRef.current;
      const effectiveTool =
        currentTool === 'eyedropper' && (previousTool === 'brush' || previousTool === 'eraser')
          ? previousTool
          : currentTool;
      if (effectiveTool !== 'brush' && effectiveTool !== 'eraser') return null;
      return event.altKey ? 'polygonal' : 'freehand';
    },
    [currentTool, previousToolRef]
  );

  const eventToCanvasPoint = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): CanvasPoint | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      return clientToCanvasPoint(canvas, event.clientX, event.clientY);
    },
    [canvasRef]
  );

  return {
    resolveTemporaryLassoMode,
    eventToCanvasPoint,
    beginTemporaryLasso: (
      point: CanvasPoint,
      mode: TemporaryLassoMode,
      event: React.PointerEvent<HTMLDivElement>
    ) => beginTemporaryLasso(point.x, point.y, mode, event),
    moveTemporaryLasso: (point: CanvasPoint, event: React.PointerEvent<HTMLDivElement>) =>
      moveTemporaryLasso(point.x, point.y, event),
    endTemporaryLasso: (point: CanvasPoint) => endTemporaryLasso(point.x, point.y),
    cancelTemporaryLasso,
  };
}
