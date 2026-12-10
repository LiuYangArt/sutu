import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToastLayer } from './ToastLayer';
import { useToastStore } from '@/stores/toast';

describe('ToastLayer & useToastStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.useRealTimers();
  });

  it('invokes inline action callback and dismisses toast by default', () => {
    const onUndo = vi.fn();
    render(<ToastLayer />);

    act(() => {
      useToastStore.getState().pushToast('Deleted item', {
        variant: 'info',
        action: { label: 'Undo', onClick: onUndo },
      });
    });

    const actionButton = screen.getByRole('button', { name: 'Undo' });
    fireEvent.click(actionButton);

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('pauses auto-dismiss while hovered and resumes after mouse leave', () => {
    render(<ToastLayer />);

    act(() => {
      useToastStore.getState().pushToast('Saved', { durationMs: 2000 });
    });

    const toastEl = screen.getByRole('status');
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    fireEvent.mouseEnter(toastEl);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);

    fireEvent.mouseLeave(toastEl);
    act(() => {
      vi.advanceTimersByTime(1100);
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('supports manual close button', () => {
    render(<ToastLayer />);

    act(() => {
      useToastStore.getState().pushToast('Notice');
    });

    const closeBtn = screen.getByRole('button');
    fireEvent.click(closeBtn);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
