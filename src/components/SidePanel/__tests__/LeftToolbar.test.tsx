import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { LeftToolbar } from '../LeftToolbar';
import { useSelectionStore } from '@/stores/selection';
import { useToolStore } from '@/stores/tool';

describe('LeftToolbar', () => {
  beforeEach(() => {
    useSelectionStore.getState().setSelectionShape('rect');
    useToolStore.setState((state) => ({
      ...state,
      currentTool: 'brush',
    }));
  });

  it('updates marquee icon when selection shape changes', () => {
    const { rerender } = render(<LeftToolbar />);
    const marqueeButton = screen.getByTitle(/Marquee/);

    const rectIcon = marqueeButton.querySelector('svg');
    expect(rectIcon?.classList.contains('lucide-square-dashed')).toBe(true);

    act(() => {
      useSelectionStore.getState().setSelectionShape('circle');
    });
    rerender(<LeftToolbar />);

    const circleIcon = marqueeButton.querySelector('svg');
    expect(circleIcon?.classList.contains('lucide-circle-dashed')).toBe(true);
  });

  it('selects the fan brush from its dedicated entry', () => {
    render(<LeftToolbar />);
    act(() => screen.getByTitle(/Fan Brush.*\(F\)/).click());
    expect(useToolStore.getState().currentTool).toBe('fan-brush');
  });

  it('opens the tone group and restores the original brush profile', () => {
    const store = useToolStore.getState();
    store.setCurrentSize(37);
    render(<LeftToolbar />);
    fireEvent.click(screen.getByRole('button', { name: 'Dodge' }));
    expect(useToolStore.getState()).toMatchObject({
      currentTool: 'dodge',
      pressureSizeEnabled: false,
      pressureOpacityEnabled: false,
      toneSettings: { exposure: 50, protectTones: true },
    });
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Dodge' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Burn/ }));
    expect(useToolStore.getState().currentTool).toBe('burn');
    act(() => store.setTool('brush'));
    expect(store.getCurrentSize()).toBe(37);
  });

  it('shows the texture lasso shortcut in its tooltip', () => {
    render(<LeftToolbar />);

    expect(screen.getByTitle('Texture Lasso (L)')).toBeInTheDocument();
  });
});
