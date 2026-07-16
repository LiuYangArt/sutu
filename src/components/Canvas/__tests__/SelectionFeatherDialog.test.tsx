import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SelectionFeatherDialog } from '../SelectionFeatherDialog';
import { useUiInteractionStore } from '@/stores/uiInteraction';

describe('SelectionFeatherDialog', () => {
  beforeEach(() => {
    useUiInteractionStore.getState().resetCanvasInputLock();
  });

  it('confirms synchronously and unmounts before async work is started by the parent', () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    const { rerender } = render(
      <SelectionFeatherDialog isOpen initialValue={8} onClose={onClose} onConfirm={onConfirm} />
    );

    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(8);

    rerender(
      <SelectionFeatherDialog
        isOpen={false}
        initialValue={8}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(0);
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['outside', () => fireEvent.mouseDown(screen.getByTestId('selection-feather-overlay'))],
    ['close', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
  ])('closes through %s without confirming', (_name, close) => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(
      <SelectionFeatherDialog isOpen initialValue={4} onClose={onClose} onConfirm={onConfirm} />
    );
    close();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('releases the canvas input lock on unmount', () => {
    const { unmount } = render(
      <SelectionFeatherDialog isOpen initialValue={4} onClose={vi.fn()} onConfirm={vi.fn()} />
    );
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(1);
    unmount();
    expect(useUiInteractionStore.getState().canvasInputLockCount).toBe(0);
  });
});
