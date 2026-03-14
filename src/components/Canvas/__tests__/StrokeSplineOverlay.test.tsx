import { fireEvent, render } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { StrokeSplineOverlay } from '../StrokeSplineOverlay';
import type { SplinePathModel } from '../splineStroke/types';

beforeAll(() => {
  if (!Element.prototype.setPointerCapture) {
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      value: () => {},
      configurable: true,
    });
  }
  if (!Element.prototype.releasePointerCapture) {
    Object.defineProperty(Element.prototype, 'releasePointerCapture', {
      value: () => {},
      configurable: true,
    });
  }
  if (!Element.prototype.hasPointerCapture) {
    Object.defineProperty(Element.prototype, 'hasPointerCapture', {
      value: () => false,
      configurable: true,
    });
  }
});

const spline: SplinePathModel = {
  closed: true,
  anchors: [
    {
      id: 'a0',
      x: 20,
      y: 20,
      handleIn: { x: 10, y: 10 },
      handleOut: { x: 40, y: 22 },
      kind: 'smooth',
      role: 'turn',
    },
    {
      id: 'a1',
      x: 70,
      y: 40,
      handleIn: { x: 55, y: 32 },
      handleOut: { x: 85, y: 45 },
      kind: 'smooth',
      role: 'support',
    },
  ],
};

function createDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('StrokeSplineOverlay', () => {
  it('only exposes handles for key turn anchors and keeps events from bubbling to parent canvas', () => {
    const onParentPointerDown = vi.fn();
    const onMoveAnchor = vi.fn();
    const onMoveHandle = vi.fn();
    const onEditComplete = vi.fn();

    const { container } = render(
      <div onPointerDown={onParentPointerDown}>
        <StrokeSplineOverlay
          spline={spline}
          status="editing"
          scale={2}
          offsetX={10}
          offsetY={20}
          commitLabel="Commit"
          cancelLabel="Cancel"
          closedLabel="Closed"
          onCommit={vi.fn()}
          onCancel={vi.fn()}
          onClosedChange={vi.fn()}
          onMoveAnchor={onMoveAnchor}
          onMoveHandle={onMoveHandle}
          onEditComplete={onEditComplete}
        />
      </div>
    );

    const svg = container.querySelector('svg.stroke-spline-overlay__svg') as SVGSVGElement | null;
    expect(svg).not.toBeNull();
    vi.spyOn(svg!, 'getBoundingClientRect').mockReturnValue(createDomRect(100, 200, 800, 600));

    const handles = container.querySelectorAll('circle.stroke-spline-overlay__handle-point');
    expect(handles).toHaveLength(2);

    const firstHandle = handles[0] as SVGCircleElement;
    fireEvent.pointerDown(firstHandle, { pointerId: 7, clientX: 132, clientY: 226, buttons: 1 });
    fireEvent.pointerMove(firstHandle, { pointerId: 7, clientX: 164, clientY: 250, buttons: 1 });
    fireEvent.pointerUp(firstHandle, { pointerId: 7, clientX: 164, clientY: 250, buttons: 0 });

    expect(onParentPointerDown).not.toHaveBeenCalled();
    expect(onMoveAnchor).not.toHaveBeenCalled();
    expect(onMoveHandle).toHaveBeenCalled();
    expect(onEditComplete).toHaveBeenCalledTimes(1);

    const lastCall = onMoveHandle.mock.calls[onMoveHandle.mock.calls.length - 1]!;
    expect(lastCall[0]).toBe('a0');
    expect(lastCall[1]).toBe('in');
    expect(Number.isFinite(lastCall[2])).toBe(true);
    expect(Number.isFinite(lastCall[3])).toBe(true);
  });
});
