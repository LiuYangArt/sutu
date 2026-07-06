import type React from 'react';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCanvasRightButtonLassoGesture } from '../canvasRuntime/useCanvasRightButtonLassoGesture';

function makeEvent(init: { clientX?: number; clientY?: number; altKey?: boolean } = {}) {
  return {
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    altKey: init.altKey ?? false,
  } as React.PointerEvent<HTMLDivElement>;
}

function makeCanvasRef(): React.RefObject<HTMLCanvasElement | null> {
  const canvas = document.createElement('canvas');
  canvas.width = 200;
  canvas.height = 100;
  canvas.getBoundingClientRect = vi.fn(
    () =>
      ({
        left: 10,
        top: 20,
        width: 400,
        height: 200,
        right: 410,
        bottom: 220,
      }) as DOMRect
  );
  return { current: canvas };
}

describe('useCanvasRightButtonLassoGesture', () => {
  it('treats temporary Alt eyedropper from brush as polygonal lasso source', () => {
    const { result } = renderHook(() =>
      useCanvasRightButtonLassoGesture({
        currentTool: 'eyedropper',
        previousToolRef: { current: 'brush' },
        canvasRef: makeCanvasRef(),
        beginTemporaryLasso: vi.fn(() => true),
        moveTemporaryLasso: vi.fn(),
        endTemporaryLasso: vi.fn(),
        cancelTemporaryLasso: vi.fn(),
      })
    );

    expect(result.current.resolveTemporaryLassoMode(makeEvent({ altKey: true }))).toBe('polygonal');
  });

  it('maps right-button gesture points through the canvas rect', () => {
    const { result } = renderHook(() =>
      useCanvasRightButtonLassoGesture({
        currentTool: 'brush',
        previousToolRef: { current: null },
        canvasRef: makeCanvasRef(),
        beginTemporaryLasso: vi.fn(() => true),
        moveTemporaryLasso: vi.fn(),
        endTemporaryLasso: vi.fn(),
        cancelTemporaryLasso: vi.fn(),
      })
    );

    expect(result.current.eventToCanvasPoint(makeEvent({ clientX: 210, clientY: 120 }))).toEqual({
      x: 100,
      y: 50,
    });
  });
});
