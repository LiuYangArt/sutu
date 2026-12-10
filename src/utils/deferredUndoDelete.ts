import { useToastStore } from '@/stores/toast';

export interface DeferredUndoDeleteOptions {
  message: string;
  undoLabel: string;
  applyOptimistic: () => void;
  restore: () => void;
  commit: () => Promise<void> | void;
  onCommitError?: (error: unknown) => void;
  durationMs?: number;
}

/**
 * Schedules a non-blocking delete with an undo window in the Toast layer.
 * - Immediately applies the optimistic state removal.
 * - Clicking "Undo" cancels persistence and restores the previous state cleanly.
 * - Dismissing the toast (timeout or manual close) commits the real deletion.
 */
export function scheduleDeferredUndoDelete(options: DeferredUndoDeleteOptions): void {
  let settled = false;
  let restored = false;

  const commitNow = (): void => {
    if (settled || restored) return;
    settled = true;
    void Promise.resolve(options.commit()).catch((error) => {
      options.restore();
      options.onCommitError?.(error);
    });
  };

  options.applyOptimistic();

  useToastStore.getState().pushToast(options.message, {
    variant: 'info',
    durationMs: options.durationMs ?? 6000,
    action: {
      label: options.undoLabel,
      onClick: () => {
        if (settled || restored) return;
        restored = true;
        settled = true;
        options.restore();
      },
    },
    onDismiss: (reason) => {
      if (reason === 'action') return;
      commitNow();
    },
  });
}
