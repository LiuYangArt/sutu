/**
 * Serial, coalescing save queue for one persistence target.
 *
 * Requests only mark the target as wanting a run: the task itself reads what is dirty when
 * it executes, so any number of requests made while a run is in flight collapse into one
 * follow-up run. Failed runs are retried with the configured back-off; `flush()` callers
 * get the error instead of waiting for the retries.
 */
export interface PersistLaneOptions {
  run: () => Promise<void>;
  /** Delays before automatic retries after a failure; empty disables retrying. */
  retryDelaysMs: readonly number[];
  onError: (error: unknown) => void;
}

export interface PersistLane {
  /** Ask for a run after `debounceMs` (restarted by later requests). */
  request(options?: { debounceMs?: number }): void;
  /** Run now (after the current run) and resolve once a run that started after the call succeeds. */
  flush(): Promise<void>;
  /** No run in flight (pending debounce or retry timers do not count). */
  isIdle(): boolean;
  /** Drop pending timers and retries (used before replacing the loaded board). */
  cancelPending(): void;
}

interface FlushWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

export function createPersistLane(options: PersistLaneOptions): PersistLane {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerun = false;
  let retryAttempt = 0;
  let pendingWaiters: FlushWaiter[] = [];

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const loop = async (): Promise<void> => {
    running = true;
    try {
      while (rerun) {
        rerun = false;
        const waiters = pendingWaiters;
        pendingWaiters = [];
        try {
          await options.run();
          retryAttempt = 0;
          for (const waiter of waiters) waiter.resolve();
        } catch (error) {
          for (const waiter of waiters) waiter.reject(error);
          options.onError(error);
          const delay = options.retryDelaysMs[retryAttempt];
          retryAttempt += 1;
          if (delay !== undefined && !rerun) {
            clearTimer();
            timer = setTimeout(() => {
              timer = null;
              start();
            }, delay);
          } else if (delay === undefined) {
            retryAttempt = 0;
          }
        }
      }
    } finally {
      running = false;
    }
  };

  const start = (): void => {
    rerun = true;
    if (!running) void loop();
  };

  return {
    request(requestOptions) {
      const debounceMs = requestOptions?.debounceMs ?? 0;
      if (running) {
        rerun = true;
        return;
      }
      clearTimer();
      if (debounceMs <= 0) {
        start();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        start();
      }, debounceMs);
    },

    flush() {
      clearTimer();
      return new Promise<void>((resolve, reject) => {
        pendingWaiters.push({ resolve, reject });
        start();
      });
    },

    isIdle() {
      return !running;
    },

    cancelPending() {
      clearTimer();
      retryAttempt = 0;
    },
  };
}
