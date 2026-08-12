import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ColorQuickPanel } from '../ColorQuickPanel';
import { useToolStore } from '@/stores/tool';

describe('ColorQuickPanel', () => {
  beforeEach(() => {
    useToolStore.setState({
      brushColor: '#112233',
      backgroundColor: '#ffffff',
      recentSwatches: [],
    });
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

  it('declares a canvas input boundary and contains picker pointerdown events', () => {
    const onOuterPointerDown = vi.fn();
    const { container } = render(
      <div onPointerDown={onOuterPointerDown}>
        <ColorQuickPanel isOpen anchorX={220} anchorY={180} onRequestClose={vi.fn()} />
      </div>
    );

    const panel = container.querySelector('.color-quick-panel') as HTMLDivElement;
    const saturationSquare = panel.querySelector('.saturation-square') as HTMLDivElement;
    expect(panel).toHaveAttribute('data-canvas-input-boundary', 'true');
    expect(saturationSquare).toBeInTheDocument();
    expect(panel).toContainElement(saturationSquare);

    fireEvent.pointerDown(saturationSquare, { pointerId: 41, button: 0, buttons: 1 });
    expect(onOuterPointerDown).not.toHaveBeenCalled();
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
