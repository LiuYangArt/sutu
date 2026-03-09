import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { useCanvasTouchGestures } from '../useCanvasTouchGestures';
import { useViewportStore } from '@/stores/viewport';

interface HookContext {
  container: HTMLDivElement;
  containerRef: RefObject<HTMLDivElement | null>;
}

function createHookContext(): HookContext {
  const container = document.createElement('div');
  Object.assign(container, {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
  });
  container.getBoundingClientRect = vi.fn(
    () =>
      ({
        left: 0,
        top: 0,
        width: 400,
        height: 300,
        right: 400,
        bottom: 300,
      }) as DOMRect
  );

  return {
    container,
    containerRef: { current: container },
  };
}

function createPointerEvent(
  ctx: HookContext,
  init: Partial<PointerEvent> & {
    pointerId: number;
    clientX: number;
    clientY: number;
    pointerType?: string;
  }
): React.PointerEvent<HTMLDivElement> {
  return {
    pointerId: init.pointerId,
    pointerType: init.pointerType ?? 'touch',
    clientX: init.clientX,
    clientY: init.clientY,
    currentTarget: ctx.container,
    nativeEvent: {
      pointerId: init.pointerId,
      pointerType: init.pointerType ?? 'touch',
      clientX: init.clientX,
      clientY: init.clientY,
    } as PointerEvent,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as React.PointerEvent<HTMLDivElement>;
}

describe('useCanvasTouchGestures', () => {
  beforeEach(() => {
    useViewportStore.setState({
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      isPanning: false,
    });
  });

  it('does not intercept single-touch pointer down', () => {
    const ctx = createHookContext();
    const pan = vi.fn();
    const setScale = vi.fn();
    const cancelMainPointerSession = vi.fn();

    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan,
        setScale,
        cancelMainPointerSession,
      })
    );

    const firstTouch = createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 });

    let consumed = false;
    act(() => {
      consumed = result.current.handlePointerDown(firstTouch);
    });

    expect(consumed).toBe(false);
    expect(cancelMainPointerSession).not.toHaveBeenCalled();
    expect(pan).not.toHaveBeenCalled();
    expect(setScale).not.toHaveBeenCalled();
  });

  it('does not intercept single-touch pointer release', () => {
    const ctx = createHookContext();
    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan: vi.fn(),
        setScale: vi.fn(),
        cancelMainPointerSession: vi.fn(),
      })
    );

    act(() => {
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
    });

    let consumed = true;
    act(() => {
      consumed = result.current.handlePointerUp(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
    });

    expect(consumed).toBe(false);
  });

  it('starts a gesture on the second touch and cancels the existing touch session', () => {
    const ctx = createHookContext();
    const pan = vi.fn((deltaX: number, deltaY: number) => {
      useViewportStore.getState().pan(deltaX, deltaY);
    });
    const setScale = vi.fn((scale: number, centerX?: number, centerY?: number) => {
      useViewportStore.getState().setScale(scale, centerX, centerY);
    });
    const cancelMainPointerSession = vi.fn();

    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan,
        setScale,
        cancelMainPointerSession,
      })
    );

    act(() => {
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
    });

    let consumed = false;
    act(() => {
      consumed = result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 2, clientX: 200, clientY: 100 })
      );
    });

    expect(consumed).toBe(true);
    expect(cancelMainPointerSession).toHaveBeenCalledTimes(1);
    expect(cancelMainPointerSession).toHaveBeenCalledWith({
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    });
  });

  it('updates viewport pan and pinch scale from a two-finger gesture', () => {
    const ctx = createHookContext();
    const pan = vi.fn((deltaX: number, deltaY: number) => {
      useViewportStore.getState().pan(deltaX, deltaY);
    });
    const setScale = vi.fn((scale: number, centerX?: number, centerY?: number) => {
      useViewportStore.getState().setScale(scale, centerX, centerY);
    });

    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan,
        setScale,
        cancelMainPointerSession: vi.fn(),
      })
    );

    act(() => {
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 2, clientX: 200, clientY: 100 })
      );
    });

    act(() => {
      result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 1, clientX: 110, clientY: 100 })
      );
      result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 2, clientX: 210, clientY: 100 })
      );
    });

    let state = useViewportStore.getState();
    expect(state.scale).toBeCloseTo(1, 5);
    expect(state.offsetX).toBeCloseTo(10, 5);
    expect(state.offsetY).toBeCloseTo(0, 5);

    act(() => {
      result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 1, clientX: 90, clientY: 100 })
      );
      result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 2, clientX: 210, clientY: 100 })
      );
    });

    state = useViewportStore.getState();
    expect(state.scale).toBeCloseTo(1.2, 5);
    expect(state.offsetX).toBeCloseTo(-30, 5);
    expect(state.offsetY).toBeCloseTo(-20, 5);
    expect(pan).toHaveBeenCalled();
    expect(setScale).toHaveBeenCalled();
  });

  it('keeps the remaining touch suppressed after cancel and clears on release', () => {
    const ctx = createHookContext();
    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan: vi.fn(),
        setScale: vi.fn(),
        cancelMainPointerSession: vi.fn(),
      })
    );

    act(() => {
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 2, clientX: 200, clientY: 100 })
      );
    });

    let consumedCancel = false;
    act(() => {
      consumedCancel = result.current.handlePointerCancel(
        createPointerEvent(ctx, { pointerId: 2, clientX: 200, clientY: 100 })
      );
    });

    let consumedMove = false;
    act(() => {
      consumedMove = result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 1, clientX: 110, clientY: 100 })
      );
    });

    let consumedUp = false;
    act(() => {
      consumedUp = result.current.handlePointerUp(
        createPointerEvent(ctx, { pointerId: 1, clientX: 110, clientY: 100 })
      );
    });

    let newSingleTouchConsumed = true;
    act(() => {
      newSingleTouchConsumed = result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 3, clientX: 140, clientY: 120 })
      );
    });

    expect(consumedCancel).toBe(true);
    expect(consumedMove).toBe(true);
    expect(consumedUp).toBe(true);
    expect(newSingleTouchConsumed).toBe(false);
  });

  it('clears gesture state on window blur', () => {
    const ctx = createHookContext();
    const { result } = renderHook(() =>
      useCanvasTouchGestures({
        containerRef: ctx.containerRef,
        pan: vi.fn(),
        setScale: vi.fn(),
        cancelMainPointerSession: vi.fn(),
      })
    );

    act(() => {
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 1, clientX: 100, clientY: 100 })
      );
      result.current.handlePointerDown(
        createPointerEvent(ctx, { pointerId: 2, clientX: 200, clientY: 100 })
      );
    });

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    let consumed = true;
    act(() => {
      consumed = result.current.handlePointerMove(
        createPointerEvent(ctx, { pointerId: 1, clientX: 120, clientY: 100 })
      );
    });

    expect(consumed).toBe(false);
  });
});
