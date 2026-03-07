import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useStableScrollbarDrag } from './useStableScrollbarDrag';

function ScrollHarness(): JSX.Element {
  const { containerRef, events } = useStableScrollbarDrag();
  return <div data-testid="scrollable" ref={containerRef} {...events} />;
}

function mockScrollableGeometry(element: HTMLDivElement): void {
  Object.defineProperty(element, 'clientWidth', { value: 200, configurable: true });
  Object.defineProperty(element, 'offsetWidth', { value: 218, configurable: true });
  Object.defineProperty(element, 'clientHeight', { value: 200, configurable: true });
  Object.defineProperty(element, 'offsetHeight', { value: 218, configurable: true });
  Object.defineProperty(element, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(element, 'scrollTop', { value: 0, writable: true, configurable: true });
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      right: 218,
      bottom: 218,
      width: 218,
      height: 218,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

describe('useStableScrollbarDrag', () => {
  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      Object.defineProperty(window, 'PointerEvent', {
        value: MouseEvent,
        configurable: true,
      });
    }
  });

  it('按住竖向 scrollbar 后拖出 thumb 区域仍持续滚动直到 pointerup', () => {
    render(<ScrollHarness />);
    const element = screen.getByTestId('scrollable') as HTMLDivElement;
    mockScrollableGeometry(element);
    Object.defineProperty(element, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(element, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(element, {
      pointerId: 1,
      button: 0,
      buttons: 1,
      clientX: 210,
      clientY: 60,
    });

    fireEvent.pointerMove(window, {
      pointerId: 1,
      buttons: 1,
      clientX: 16,
      clientY: 120,
    });
    const afterMove = element.scrollTop;
    expect(afterMove).toBeGreaterThan(0);

    fireEvent.pointerUp(window, {
      pointerId: 1,
      clientX: 16,
      clientY: 120,
    });
    const stopped = element.scrollTop;

    fireEvent.pointerMove(window, {
      pointerId: 1,
      buttons: 1,
      clientX: 16,
      clientY: 170,
    });
    expect(element.scrollTop).toBe(stopped);
  });

  it('点击内容区不会启动 scrollbar drag', () => {
    render(<ScrollHarness />);
    const element = screen.getByTestId('scrollable') as HTMLDivElement;
    mockScrollableGeometry(element);
    Object.defineProperty(element, 'setPointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(element, {
      pointerId: 2,
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 60,
    });
    fireEvent.pointerMove(window, {
      pointerId: 2,
      buttons: 1,
      clientX: 100,
      clientY: 120,
    });

    expect(element.setPointerCapture).not.toHaveBeenCalled();
    expect(element.scrollTop).toBe(0);
  });

  it('lostpointercapture 会终止滚动会话', () => {
    render(<ScrollHarness />);
    const element = screen.getByTestId('scrollable') as HTMLDivElement;
    mockScrollableGeometry(element);
    Object.defineProperty(element, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(element, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(element, {
      pointerId: 3,
      button: 0,
      buttons: 1,
      clientX: 210,
      clientY: 60,
    });
    fireEvent.pointerMove(window, {
      pointerId: 3,
      buttons: 1,
      clientX: 210,
      clientY: 110,
    });
    expect(element.scrollTop).toBeGreaterThan(0);

    fireEvent.lostPointerCapture(element, {
      pointerId: 3,
      clientX: 210,
      clientY: 110,
    });
    const stopped = element.scrollTop;

    fireEvent.pointerMove(window, {
      pointerId: 3,
      buttons: 1,
      clientX: 210,
      clientY: 170,
    });
    expect(element.scrollTop).toBe(stopped);
  });
});
