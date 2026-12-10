import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useModalDialog } from '../useModalDialog';

function TestModalHarness({
  onClose,
  onSubmit,
  disabled = false,
}: {
  onClose: () => void;
  onSubmit?: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const handleClose = () => {
    onClose();
    setOpen(false);
  };

  const { backdropProps, dialogProps } = useModalDialog({
    isOpen: open,
    onClose: handleClose,
    onSubmit,
    disabled,
    initialFocusRef: inputRef,
    dialogRef,
  });

  return (
    <div>
      <button type="button">Outside Trigger</button>
      {open && (
        <div data-testid="backdrop" {...backdropProps}>
          <div ref={dialogRef} role="dialog" aria-modal="true" {...dialogProps}>
            <input ref={inputRef} aria-label="name" type="text" />
            <button type="button" onClick={handleClose}>
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

describe('useModalDialog', () => {
  it('closes on Escape and submits on non-composing Enter', () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    render(<TestModalHarness onClose={onClose} onSubmit={onSubmit} />);

    const input = screen.getByLabelText('name');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('dismisses on backdrop click but ignores drag starting inside dialog', () => {
    const onClose = vi.fn();
    render(<TestModalHarness onClose={onClose} />);

    const backdrop = screen.getByTestId('backdrop');
    const input = screen.getByLabelText('name');

    // Drag starts inside dialog and releases on backdrop -> should NOT close
    fireEvent.pointerDown(input);
    fireEvent.pointerUp(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    // Press and release directly on backdrop -> closes
    fireEvent.pointerDown(backdrop);
    fireEvent.pointerUp(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not dismiss while disabled', () => {
    const onClose = vi.fn();
    render(<TestModalHarness onClose={onClose} disabled />);

    const dialog = screen.getByRole('dialog');
    act(() => {
      fireEvent.keyDown(dialog, { key: 'Escape' });
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});
