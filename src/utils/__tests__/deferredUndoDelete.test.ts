import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToastStore } from '@/stores/toast';
import { scheduleDeferredUndoDelete } from '../deferredUndoDelete';

describe('scheduleDeferredUndoDelete', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.useRealTimers();
  });

  it('restores state and skips commit when undo action is triggered', () => {
    const applyOptimistic = vi.fn();
    const restore = vi.fn();
    const commit = vi.fn();

    scheduleDeferredUndoDelete({
      message: 'Deleted brush',
      undoLabel: 'Undo',
      applyOptimistic,
      restore,
      commit,
      durationMs: 5000,
    });

    expect(applyOptimistic).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();

    const toast = useToastStore.getState().toasts[0];
    expect(toast?.action?.label).toBe('Undo');
    toast?.action?.onClick();
    useToastStore.getState().removeToast(toast!.id, 'action');

    vi.advanceTimersByTime(6000);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it('commits deletion once toast times out without undo', () => {
    const applyOptimistic = vi.fn();
    const restore = vi.fn();
    const commit = vi.fn();

    scheduleDeferredUndoDelete({
      message: 'Deleted pattern',
      undoLabel: 'Undo',
      applyOptimistic,
      restore,
      commit,
      durationMs: 3000,
    });

    vi.advanceTimersByTime(3100);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores state and reports error if commit rejects', async () => {
    const restore = vi.fn();
    const onCommitError = vi.fn();

    scheduleDeferredUndoDelete({
      message: 'Deleted item',
      undoLabel: 'Undo',
      applyOptimistic: vi.fn(),
      restore,
      commit: () => Promise.reject(new Error('disk error')),
      onCommitError,
      durationMs: 1000,
    });

    vi.advanceTimersByTime(1100);
    await Promise.resolve();
    await Promise.resolve();

    expect(restore).toHaveBeenCalledTimes(1);
    expect(onCommitError).toHaveBeenCalledTimes(1);
  });
});
