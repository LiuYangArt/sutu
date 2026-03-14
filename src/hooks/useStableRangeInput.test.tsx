import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { useStableRangeInput } from './useStableRangeInput';

interface RangeHarnessProps {
  min?: number;
  max?: number;
  step?: number;
  initialValue?: number;
  disabled?: boolean;
  onValueCommit?: (value: number) => void;
}

function RangeHarness({
  min = 0,
  max = 100,
  step = 1,
  initialValue = 50,
  disabled = false,
  onValueCommit,
}: RangeHarnessProps): JSX.Element {
  const [value, setValue] = useState(initialValue);
  const { inputRef, events } = useStableRangeInput({
    min,
    max,
    step,
    disabled,
    onValueChange: setValue,
    onValueCommit,
  });

  return (
    <input
      data-testid="stable-range"
      ref={inputRef}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => setValue(Number(event.target.value))}
      disabled={disabled}
      {...events}
    />
  );
}

function mockRect(input: HTMLInputElement): void {
  Object.defineProperty(input, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 10,
      top: 10,
      right: 110,
      bottom: 30,
      width: 100,
      height: 20,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    }),
  });
}

describe('useStableRangeInput', () => {
  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      Object.defineProperty(window, 'PointerEvent', {
        value: MouseEvent,
        configurable: true,
      });
    }
  });

  it('拖拽超出 thumb 后仍持续更新，直到 pointerup', () => {
    render(<RangeHarness />);
    const input = screen.getByTestId('stable-range') as HTMLInputElement;
    mockRect(input);
    Object.defineProperty(input, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(input, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(input, {
      pointerId: 1,
      button: 0,
      buttons: 1,
      clientX: 60,
    });
    expect(input.value).toBe('50');

    fireEvent.pointerMove(window, {
      pointerId: 1,
      buttons: 1,
      clientX: 150,
    });
    expect(input.value).toBe('100');

    fireEvent.pointerUp(window, {
      pointerId: 1,
      clientX: 150,
    });

    fireEvent.pointerMove(window, {
      pointerId: 1,
      buttons: 1,
      clientX: 10,
    });
    expect(input.value).toBe('100');
  });

  it('按 step 对结果取整', () => {
    render(<RangeHarness min={0} max={1} step={0.01} initialValue={0.5} />);
    const input = screen.getByTestId('stable-range') as HTMLInputElement;
    mockRect(input);
    Object.defineProperty(input, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(input, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(input, {
      pointerId: 2,
      button: 0,
      buttons: 1,
      clientX: 43,
    });

    expect(Number(input.value)).toBeCloseTo(0.33, 2);
  });

  it('从 thumb 边缘起拖时不会先跳值，再按位移连续拖动', () => {
    render(<RangeHarness initialValue={50} />);
    const input = screen.getByTestId('stable-range') as HTMLInputElement;
    mockRect(input);
    Object.defineProperty(input, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(input, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(input, {
      pointerId: 4,
      button: 0,
      buttons: 1,
      clientX: 54,
    });
    expect(input.value).toBe('50');

    fireEvent.pointerMove(window, {
      pointerId: 4,
      buttons: 1,
      clientX: 64,
    });
    expect(input.value).toBe('60');
  });

  it('disabled 时不启动拖拽', () => {
    render(<RangeHarness disabled initialValue={25} />);
    const input = screen.getByTestId('stable-range') as HTMLInputElement;
    mockRect(input);
    Object.defineProperty(input, 'setPointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(input, {
      pointerId: 3,
      button: 0,
      buttons: 1,
      clientX: 100,
    });
    fireEvent.pointerMove(window, {
      pointerId: 3,
      buttons: 1,
      clientX: 110,
    });

    expect(input.value).toBe('25');
  });

  it('pointerup 时触发一次提交回调', () => {
    const handleValueCommit = vi.fn();
    render(<RangeHarness initialValue={20} onValueCommit={handleValueCommit} />);
    const input = screen.getByTestId('stable-range') as HTMLInputElement;
    mockRect(input);
    Object.defineProperty(input, 'setPointerCapture', { value: vi.fn(), configurable: true });
    Object.defineProperty(input, 'releasePointerCapture', { value: vi.fn(), configurable: true });

    fireEvent.pointerDown(input, {
      pointerId: 8,
      button: 0,
      buttons: 1,
      clientX: 70,
    });
    fireEvent.pointerMove(window, {
      pointerId: 8,
      buttons: 1,
      clientX: 90,
    });
    fireEvent.pointerUp(window, {
      pointerId: 8,
      clientX: 90,
    });

    expect(handleValueCommit).toHaveBeenCalledTimes(1);
    expect(handleValueCommit).toHaveBeenCalledWith(Number(input.value));
  });
});
