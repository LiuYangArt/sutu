import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { usePointerDrag } from './usePointerDrag';

interface DragHarnessProps {
  onChange?: ReturnType<typeof vi.fn>;
  onDragEnd?: ReturnType<typeof vi.fn>;
  onParentPointerDown?: ReturnType<typeof vi.fn>;
}

function DragHarness({ onChange, onDragEnd, onParentPointerDown }: DragHarnessProps): JSX.Element {
  const handleChange = onChange ?? vi.fn();
  const { containerRef, events } = usePointerDrag(handleChange, { onDragEnd });

  return (
    <div data-testid="drag-parent" onPointerDown={onParentPointerDown}>
      <div data-testid="drag-surface" ref={containerRef} {...events} />
    </div>
  );
}

function mockSurfaceGeometry(surface: HTMLDivElement): void {
  Object.defineProperty(surface, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

describe('usePointerDrag', () => {
  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      Object.defineProperty(window, 'PointerEvent', {
        value: MouseEvent,
        configurable: true,
      });
    }
  });

  it('pointerleave 不会终止拖拽，且 pointerdown 不会冒泡到父层', () => {
    const onChange = vi.fn();
    const onDragEnd = vi.fn();
    const onParentPointerDown = vi.fn();
    render(
      <DragHarness
        onChange={onChange}
        onDragEnd={onDragEnd}
        onParentPointerDown={onParentPointerDown}
      />
    );

    const surface = screen.getByTestId('drag-surface');
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.defineProperty(surface, 'setPointerCapture', {
      value: setPointerCapture,
      configurable: true,
    });
    Object.defineProperty(surface, 'releasePointerCapture', {
      value: releasePointerCapture,
      configurable: true,
    });
    mockSurfaceGeometry(surface as HTMLDivElement);

    fireEvent.pointerDown(surface, {
      pointerId: 1,
      button: 0,
      buttons: 1,
      clientX: 10,
      clientY: 20,
    });
    fireEvent.pointerMove(surface, {
      pointerId: 1,
      buttons: 1,
      clientX: 20,
      clientY: 30,
    });
    fireEvent.pointerLeave(surface, {
      pointerId: 1,
      clientX: 20,
      clientY: 30,
    });
    fireEvent.pointerMove(surface, {
      pointerId: 1,
      buttons: 1,
      clientX: 35,
      clientY: 45,
    });

    expect(onParentPointerDown).not.toHaveBeenCalled();
    expect(setPointerCapture).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenNthCalledWith(1, { x: 10, y: 20, width: 100, height: 100 });
    expect(onChange).toHaveBeenNthCalledWith(2, { x: 20, y: 30, width: 100, height: 100 });
    expect(onChange).toHaveBeenNthCalledWith(3, { x: 35, y: 45, width: 100, height: 100 });
    expect(onDragEnd).not.toHaveBeenCalled();

    fireEvent.pointerUp(surface, {
      pointerId: 1,
      clientX: 35,
      clientY: 45,
    });

    expect(onDragEnd).toHaveBeenCalledTimes(1);
    expect(releasePointerCapture).toHaveBeenCalledTimes(1);
  });

  it('pointercancel 会结束拖拽并释放 capture', () => {
    const onChange = vi.fn();
    const onDragEnd = vi.fn();
    render(<DragHarness onChange={onChange} onDragEnd={onDragEnd} />);

    const surface = screen.getByTestId('drag-surface');
    const releasePointerCapture = vi.fn();
    Object.defineProperty(surface, 'setPointerCapture', {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(surface, 'releasePointerCapture', {
      value: releasePointerCapture,
      configurable: true,
    });
    mockSurfaceGeometry(surface as HTMLDivElement);

    fireEvent.pointerDown(surface, {
      pointerId: 2,
      button: 0,
      buttons: 1,
      clientX: 12,
      clientY: 18,
    });
    fireEvent.pointerCancel(surface, {
      pointerId: 2,
      clientX: 18,
      clientY: 24,
    });
    fireEvent.pointerMove(surface, {
      pointerId: 2,
      buttons: 1,
      clientX: 24,
      clientY: 30,
    });

    expect(onDragEnd).toHaveBeenCalledTimes(1);
    expect(releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('lostpointercapture 会结束拖拽并停止后续更新', () => {
    const onChange = vi.fn();
    const onDragEnd = vi.fn();
    render(<DragHarness onChange={onChange} onDragEnd={onDragEnd} />);

    const surface = screen.getByTestId('drag-surface');
    const releasePointerCapture = vi.fn();
    Object.defineProperty(surface, 'setPointerCapture', {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(surface, 'releasePointerCapture', {
      value: releasePointerCapture,
      configurable: true,
    });
    mockSurfaceGeometry(surface as HTMLDivElement);

    fireEvent.pointerDown(surface, {
      pointerId: 3,
      button: 0,
      buttons: 1,
      clientX: 8,
      clientY: 14,
    });
    fireEvent.lostPointerCapture(surface, {
      pointerId: 3,
      clientX: 12,
      clientY: 20,
    });
    fireEvent.pointerMove(surface, {
      pointerId: 3,
      buttons: 1,
      clientX: 20,
      clientY: 28,
    });

    expect(onDragEnd).toHaveBeenCalledTimes(1);
    expect(releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
