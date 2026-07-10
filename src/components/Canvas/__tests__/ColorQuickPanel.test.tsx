import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ColorQuickPanel } from '../ColorQuickPanel';
import { useToolStore } from '@/stores/tool';
import { useUiInteractionStore } from '@/stores/uiInteraction';

describe('ColorQuickPanel', () => {
  beforeEach(() => {
    useToolStore.setState({
      brushColor: '#112233',
      backgroundColor: '#ffffff',
      recentSwatches: [],
    });
    useUiInteractionStore.getState().resetCanvasInputLock();
  });

  it('renders the shared color panel at the anchored quick-panel position', () => {
    const { container } = render(
      <ColorQuickPanel isOpen anchorX={220} anchorY={180} onRequestClose={vi.fn()} />
    );

    const panel = container.querySelector('.color-quick-panel') as HTMLDivElement;
    expect(panel).toBeInTheDocument();
    expect(screen.getByLabelText('Foreground Color')).toBeInTheDocument();
    expect(panel.style.left).not.toBe('');
    expect(panel.style.top).not.toBe('');
  });

  it('locks canvas input while interacting and releases on pointer end', () => {
    const { container } = render(
      <ColorQuickPanel isOpen anchorX={220} anchorY={180} onRequestClose={vi.fn()} />
    );

    const panel = container.querySelector('.color-quick-panel') as HTMLDivElement;
    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(false);

    fireEvent.pointerDown(panel, { pointerId: 41, button: 0, buttons: 1 });
    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(true);

    fireEvent.pointerUp(panel, { pointerId: 41, button: 0, buttons: 0 });
    expect(useUiInteractionStore.getState().isCanvasInputLocked).toBe(false);
  });

  it('closes on Escape and outside pointerdown', () => {
    const onRequestClose = vi.fn();
    render(<ColorQuickPanel isOpen anchorX={220} anchorY={180} onRequestClose={onRequestClose} />);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(document.body);
    expect(onRequestClose).toHaveBeenCalledTimes(2);
  });
});
