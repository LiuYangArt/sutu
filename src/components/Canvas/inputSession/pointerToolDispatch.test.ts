import { describe, expect, it, vi } from 'vitest';
import { handlePointerUpToolDispatch } from './pointerToolDispatch';

function createParams(reason: 'pointerup' | 'pointercancel' | 'lostpointercapture') {
  const canvas = document.createElement('canvas');
  const handleSelectionPointerUp = vi.fn();
  const teardownUnifiedIngressStroke = vi.fn();
  const endPointerSession = vi.fn();
  return {
    params: {
      nativeEvent: {
        pointerId: 17,
        clientX: 25,
        clientY: 35,
      } as PointerEvent,
      completionPrefix: reason,
      canvasRef: { current: canvas },
      currentTool: 'lasso' as const,
      isPanningRef: { current: false },
      setIsPanning: vi.fn(),
      panStartRef: { current: null },
      isZoomingRef: { current: false },
      zoomStartRef: { current: null },
      isSelectionToolActive: true,
      handleSelectionPointerUp,
      handleMovePointerUp: vi.fn(() => false),
      handleGradientPointerUp: vi.fn(),
      handleTransformPointerUp: vi.fn(),
      teardownUnifiedIngressStroke,
      endPointerSession,
      eventToCanvasPoint: vi.fn(() => ({ x: 12, y: 18 })),
    },
    handleSelectionPointerUp,
    teardownUnifiedIngressStroke,
    endPointerSession,
  };
}

describe('handlePointerUpToolDispatch selection lifecycle', () => {
  it.each(['pointerup', 'pointercancel', 'lostpointercapture'] as const)(
    'forwards %s with pointer identity',
    (reason) => {
      const { params, handleSelectionPointerUp, teardownUnifiedIngressStroke, endPointerSession } =
        createParams(reason);

      expect(handlePointerUpToolDispatch(params)).toBe(true);
      expect(handleSelectionPointerUp).toHaveBeenCalledTimes(1);
      expect(handleSelectionPointerUp).toHaveBeenCalledWith(12, 18, {
        reason,
        pointerId: 17,
      });
      expect(teardownUnifiedIngressStroke).toHaveBeenCalledWith(`${reason}.selection_end`);
      expect(endPointerSession).toHaveBeenCalledWith(17);
    }
  );
});
