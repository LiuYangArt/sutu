import { act, fireEvent, render } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { StrokeSplineOverlay } from '../StrokeSplineOverlay';
import type { SplineFrameBounds, SplinePathModel } from '../splineStroke/types';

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

const frameBounds: SplineFrameBounds = {
  x: 12,
  y: 12,
  width: 72,
  height: 44,
  inflateBy: 9,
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

function dispatchPointerEvent(
  target: Element,
  type: 'pointermove' | 'pointerdown' | 'pointerup',
  params: {
    pointerId: number;
    clientX: number;
    clientY: number;
    button?: number;
    buttons?: number;
  }
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: params.button ?? 0,
    clientX: params.clientX,
    clientY: params.clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: params.pointerId });
  Object.defineProperty(event, 'buttons', { value: params.buttons ?? 0 });
  target.dispatchEvent(event);
}

describe('StrokeSplineOverlay', () => {
  it('exposes handles for all non-endpoint smooth anchors and keeps events from bubbling to parent canvas', () => {
    const onParentPointerDown = vi.fn();
    const onMoveAnchor = vi.fn();
    const onMoveHandle = vi.fn();
    const onEditComplete = vi.fn();

    const { container } = render(
      <div onPointerDown={onParentPointerDown}>
        <StrokeSplineOverlay
          spline={spline}
          frameBounds={frameBounds}
          status="editing"
          scale={2}
          offsetX={10}
          offsetY={20}
          commitLabel="Commit"
          cancelLabel="Cancel"
          closedLabel="Closed"
          circleLabel="Circle"
          isCircleMode={false}
          canConvertToCircle={false}
          onCommit={vi.fn()}
          onCancel={vi.fn()}
          onClosedChange={vi.fn()}
          onCircleModeChange={vi.fn()}
          onBeginTransformDrag={vi.fn(() => true)}
          onUpdateTransformDrag={vi.fn(() => true)}
          onFinishTransformDrag={vi.fn(() => true)}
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
    expect(handles).toHaveLength(4);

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

  it('lets secondary-button pointerdown bubble so canvas can open the brush quick panel', () => {
    const { container } = render(
      <div>
        <StrokeSplineOverlay
          spline={spline}
          frameBounds={frameBounds}
          status="editing"
          scale={2}
          offsetX={10}
          offsetY={20}
          commitLabel="Commit"
          cancelLabel="Cancel"
          closedLabel="Closed"
          circleLabel="Circle"
          isCircleMode={false}
          canConvertToCircle={false}
          onCommit={vi.fn()}
          onCancel={vi.fn()}
          onClosedChange={vi.fn()}
          onCircleModeChange={vi.fn()}
          onBeginTransformDrag={vi.fn(() => true)}
          onUpdateTransformDrag={vi.fn(() => true)}
          onFinishTransformDrag={vi.fn(() => true)}
          onMoveAnchor={vi.fn()}
          onMoveHandle={vi.fn()}
        />
      </div>
    );

    const overlayRoot = container.querySelector('div.stroke-spline-overlay') as HTMLDivElement;
    const nativePointerDown = vi.fn();
    overlayRoot.parentElement!.addEventListener('pointerdown', nativePointerDown);

    const event = new MouseEvent('pointerdown', {
      bubbles: true,
      button: 2,
      clientX: 140,
      clientY: 220,
    });
    Object.defineProperty(event, 'buttons', { value: 2 });
    overlayRoot.dispatchEvent(event);

    expect(nativePointerDown).toHaveBeenCalledTimes(1);
  });

  it('reports hover handle semantics for spline controls and rotate zone', () => {
    const onHoverHandleChange = vi.fn();

    const { container } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={vi.fn()}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
        onHoverHandleChange={onHoverHandleChange}
      />
    );

    const svg = container.querySelector('svg.stroke-spline-overlay__svg') as SVGSVGElement;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(createDomRect(100, 200, 800, 600));

    const handle = container.querySelector(
      'circle.stroke-spline-overlay__handle-point'
    ) as SVGCircleElement;
    const frameHandle = container.querySelector(
      'rect.stroke-spline-overlay__frame-handle'
    ) as SVGRectElement;
    fireEvent.pointerMove(handle, { pointerId: 8, clientX: 132, clientY: 226, buttons: 0 });
    expect(onHoverHandleChange).toHaveBeenLastCalledWith('pivot');

    fireEvent.pointerMove(frameHandle, { pointerId: 8, clientX: 134, clientY: 244, buttons: 0 });
    expect(onHoverHandleChange).toHaveBeenLastCalledWith('corner-tl');

    dispatchPointerEvent(svg, 'pointermove', {
      pointerId: 8,
      clientX: 220,
      clientY: 280,
      buttons: 0,
    });
    expect(onHoverHandleChange).toHaveBeenLastCalledWith('body');

    fireEvent.pointerMove(svg, { pointerId: 8, clientX: 100, clientY: 200, buttons: 0 });
    expect(onHoverHandleChange).toHaveBeenLastCalledWith('outside-rotate');
  });

  it('starts move transform drag when pointerdown happens inside frame body', () => {
    const onBeginTransformDrag = vi.fn(() => true);
    const onUpdateTransformDrag = vi.fn(() => true);

    const { container } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={vi.fn()}
        onBeginTransformDrag={onBeginTransformDrag}
        onUpdateTransformDrag={onUpdateTransformDrag}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    const svg = container.querySelector('svg.stroke-spline-overlay__svg') as SVGSVGElement;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(createDomRect(100, 200, 800, 600));

    act(() => {
      dispatchPointerEvent(svg, 'pointerdown', {
        pointerId: 18,
        clientX: 220,
        clientY: 280,
        buttons: 1,
      });
    });
    expect(onBeginTransformDrag).toHaveBeenCalledTimes(1);
    expect(onBeginTransformDrag).toHaveBeenLastCalledWith({
      type: 'move',
      pointerId: 18,
      startPoint: {
        x: 55,
        y: 30,
      },
    });

    act(() => {
      dispatchPointerEvent(svg, 'pointermove', {
        pointerId: 18,
        clientX: 228,
        clientY: 284,
        buttons: 1,
      });
    });
    expect(onUpdateTransformDrag).toHaveBeenCalled();
  });

  it('does not warn when rerendered with equivalent frame bounds objects', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { rerender } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={{ ...frameBounds }}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={vi.fn()}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    for (let index = 0; index < 5; index += 1) {
      rerender(
        <StrokeSplineOverlay
          spline={spline}
          frameBounds={{ ...frameBounds }}
          status="editing"
          scale={2}
          offsetX={10}
          offsetY={20}
          commitLabel="Commit"
          cancelLabel="Cancel"
          closedLabel="Closed"
          circleLabel="Circle"
          isCircleMode={false}
          canConvertToCircle={false}
          onCommit={vi.fn()}
          onCancel={vi.fn()}
          onClosedChange={vi.fn()}
          onCircleModeChange={vi.fn()}
          onBeginTransformDrag={vi.fn(() => true)}
          onUpdateTransformDrag={vi.fn(() => true)}
          onFinishTransformDrag={vi.fn(() => true)}
          onMoveAnchor={vi.fn()}
          onMoveHandle={vi.fn()}
        />
      );
    }

    expect(
      consoleError.mock.calls.some(
        ([firstArg]) =>
          typeof firstArg === 'string' && firstArg.includes('Maximum update depth exceeded')
      )
    ).toBe(false);
    consoleError.mockRestore();
  });

  it('shows circle toggle only when convertible and disables closed checkbox in circle mode', () => {
    const onCircleModeChange = vi.fn();
    const { container, rerender } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={onCircleModeChange}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    expect(container.querySelector('.stroke-spline-overlay__button--circle')).toBeNull();

    rerender(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={true}
        canConvertToCircle={true}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={onCircleModeChange}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    const circleButton = container.querySelector(
      '.stroke-spline-overlay__button--circle'
    ) as HTMLButtonElement | null;
    expect(circleButton).not.toBeNull();
    fireEvent.click(circleButton!);
    expect(onCircleModeChange).toHaveBeenCalledWith(false);

    const closedInput = container.querySelector(
      '.stroke-spline-overlay__closed-toggle input'
    ) as HTMLInputElement | null;
    expect(closedInput).not.toBeNull();
    expect(closedInput?.disabled).toBe(true);
  });

  it('renders lasso spline actions, hides closed toggle, and forwards shift-click circle conversion', () => {
    const onCircleAction = vi.fn();
    const onPolygonAction = vi.fn();
    const onToStroke = vi.fn();

    const { container, getByRole } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        showClosedToggle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={vi.fn()}
        onCircleAction={onCircleAction}
        polygonLabel="Polygon"
        onPolygonAction={onPolygonAction}
        toStrokeLabel="To Stroke Spline"
        onToStroke={onToStroke}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    expect(container.querySelector('.stroke-spline-overlay__closed-toggle')).toBeNull();

    const circleButton = container.querySelector(
      '.stroke-spline-overlay__button--circle'
    ) as HTMLButtonElement | null;
    expect(circleButton).not.toBeNull();
    fireEvent.click(circleButton!, { shiftKey: true });
    expect(onCircleAction).toHaveBeenCalledWith(true);

    const polygonButton = getByRole('button', { name: 'Polygon' });
    fireEvent.pointerDown(polygonButton, {
      pointerId: 11,
      clientX: 100,
      clientY: 100,
      buttons: 1,
    });
    fireEvent.pointerUp(polygonButton, {
      pointerId: 11,
      clientX: 100,
      clientY: 100,
      buttons: 0,
    });
    expect(onPolygonAction).toHaveBeenCalledWith(false);

    fireEvent.click(getByRole('button', { name: 'To Stroke Spline' }));
    expect(onToStroke).toHaveBeenCalledTimes(1);
  });

  it('supports polygon drag adjustments without firing plain click conversion', () => {
    const onPolygonAction = vi.fn();
    const onBeginPolygonDrag = vi.fn();
    const onUpdatePolygonDrag = vi.fn();
    const onFinishPolygonDrag = vi.fn();

    const { getByRole } = render(
      <StrokeSplineOverlay
        spline={spline}
        frameBounds={frameBounds}
        status="editing"
        scale={2}
        offsetX={10}
        offsetY={20}
        commitLabel="Commit"
        cancelLabel="Cancel"
        closedLabel="Closed"
        circleLabel="Circle"
        isCircleMode={false}
        canConvertToCircle={false}
        showClosedToggle={false}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        onClosedChange={vi.fn()}
        onCircleModeChange={vi.fn()}
        polygonLabel="Polygon"
        onPolygonAction={onPolygonAction}
        onBeginPolygonDrag={onBeginPolygonDrag}
        onUpdatePolygonDrag={onUpdatePolygonDrag}
        onFinishPolygonDrag={onFinishPolygonDrag}
        onBeginTransformDrag={vi.fn(() => true)}
        onUpdateTransformDrag={vi.fn(() => true)}
        onFinishTransformDrag={vi.fn(() => true)}
        onMoveAnchor={vi.fn()}
        onMoveHandle={vi.fn()}
      />
    );

    const polygonButton = getByRole('button', { name: 'Polygon' });
    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 21,
        clientX: 100,
        clientY: 120,
        buttons: 1,
      });
      const polygonMoveEvent = new MouseEvent('pointermove', {
        bubbles: true,
        clientX: 128,
        clientY: 120,
        shiftKey: true,
      });
      Object.defineProperty(polygonMoveEvent, 'pointerId', { value: 21 });
      Object.defineProperty(polygonMoveEvent, 'buttons', { value: 1 });
      polygonButton.dispatchEvent(polygonMoveEvent);
      const polygonUpEvent = new MouseEvent('pointerup', {
        bubbles: true,
        clientX: 128,
        clientY: 120,
        shiftKey: true,
      });
      Object.defineProperty(polygonUpEvent, 'pointerId', { value: 21 });
      Object.defineProperty(polygonUpEvent, 'buttons', { value: 0 });
      polygonButton.dispatchEvent(polygonUpEvent);
    });

    expect(onBeginPolygonDrag).toHaveBeenCalledTimes(1);
    expect(onUpdatePolygonDrag).toHaveBeenCalledWith(28, true);
    expect(onFinishPolygonDrag).toHaveBeenCalledTimes(1);
    expect(onPolygonAction).not.toHaveBeenCalled();
  });

  it('keeps toolbar position stable while polygon drag is active even if frame bounds change', () => {
    const baseProps = {
      spline,
      status: 'editing' as const,
      scale: 2,
      offsetX: 10,
      offsetY: 20,
      commitLabel: 'Commit',
      cancelLabel: 'Cancel',
      closedLabel: 'Closed',
      circleLabel: 'Circle',
      isCircleMode: false,
      canConvertToCircle: false,
      showClosedToggle: false,
      onCommit: vi.fn(),
      onCancel: vi.fn(),
      onClosedChange: vi.fn(),
      onCircleModeChange: vi.fn(),
      polygonLabel: 'Polygon',
      onPolygonAction: vi.fn(),
      onBeginPolygonDrag: vi.fn(),
      onUpdatePolygonDrag: vi.fn(),
      onFinishPolygonDrag: vi.fn(),
      onBeginTransformDrag: vi.fn(() => true),
      onUpdateTransformDrag: vi.fn(() => true),
      onFinishTransformDrag: vi.fn(() => true),
      onMoveAnchor: vi.fn(),
      onMoveHandle: vi.fn(),
    };

    const { container, getByRole, rerender } = render(
      <StrokeSplineOverlay {...baseProps} frameBounds={frameBounds} />
    );

    const overlayRoot = container.querySelector('.stroke-spline-overlay') as HTMLDivElement | null;
    const toolbar = container.querySelector(
      '.stroke-spline-overlay__toolbar'
    ) as HTMLDivElement | null;
    expect(overlayRoot).not.toBeNull();
    expect(toolbar).not.toBeNull();

    Object.defineProperty(overlayRoot!, 'clientWidth', {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(overlayRoot!, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(toolbar!, 'offsetWidth', {
      configurable: true,
      value: 120,
    });
    Object.defineProperty(toolbar!, 'offsetHeight', {
      configurable: true,
      value: 40,
    });

    act(() => {
      fireEvent(window, new Event('resize'));
    });

    const initialLeft = toolbar!.style.left;
    const initialTop = toolbar!.style.top;
    expect(initialLeft).not.toBe('');
    expect(initialTop).not.toBe('');

    const polygonButton = getByRole('button', { name: 'Polygon' });
    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 31,
        clientX: 100,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointermove', {
        pointerId: 31,
        clientX: 132,
        clientY: 120,
        buttons: 1,
      });
    });

    act(() => {
      rerender(
        <StrokeSplineOverlay
          {...baseProps}
          frameBounds={{
            x: 20,
            y: 18,
            width: 120,
            height: 76,
            inflateBy: 9,
          }}
        />
      );
    });

    expect(toolbar!.style.left).toBe(initialLeft);
    expect(toolbar!.style.top).toBe(initialTop);

    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerup', {
        pointerId: 31,
        clientX: 132,
        clientY: 120,
        buttons: 0,
      });
      fireEvent(window, new Event('resize'));
    });

    expect(toolbar!.style.left).not.toBe(initialLeft);
    expect(toolbar!.style.top).not.toBe(initialTop);
  });
});
