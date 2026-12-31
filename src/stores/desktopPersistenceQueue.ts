import { useAppExitStore } from '@/stores/appExit';

export type DesktopPersistTaskKind =
  | 'autosave'
  | 'exit-autosave'
  | 'manual-save'
  | 'layer-journal'
  | 'load';

interface ActiveTaskRecord {
  kind: DesktopPersistTaskKind;
  settled: Promise<void>;
  getLoadFailure: () => string | null;
}

let queueTail: Promise<void> = Promise.resolve();
let activeCount = 0;
let activeTasks: ActiveTaskRecord[] = [];

export function isDesktopPersistBusy(): boolean {
  return activeCount > 0;
}

export function enqueueDesktopPersistTask<T>(
  kind: DesktopPersistTaskKind,
  task: (context: {
    waitQueueMs: number;
    markLoadFailure: (message: string) => void;
  }) => Promise<T>,
  options?: { skippedValue?: T }
): Promise<T> {
  if (kind === 'autosave' && useAppExitStore.getState().phase === 'saving') {
    return Promise.resolve(options?.skippedValue as T);
  }

  const enqueuedAt = performance.now();
  const prevTail = queueTail;
  let loadFailureMessage: string | null = null;
  const markLoadFailure = (message: string): void => {
    loadFailureMessage = message;
  };

  activeCount += 1;

  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const record: ActiveTaskRecord = {
    kind,
    settled,
    getLoadFailure: () => loadFailureMessage,
  };
  activeTasks.push(record);

  const runPromise = prevTail
    .catch(() => undefined)
    .then(async () => {
      if (kind === 'autosave' && useAppExitStore.getState().phase === 'saving') {
        return options?.skippedValue as T;
      }
      const waitQueueMs = Math.max(0, performance.now() - enqueuedAt);
      try {
        return await task({ waitQueueMs, markLoadFailure });
      } catch (error) {
        if (kind === 'load' && loadFailureMessage === null) {
          loadFailureMessage = error instanceof Error ? error.message : String(error);
        }
        throw error;
      }
    })
    .finally(() => {
      activeCount = Math.max(0, activeCount - 1);
      activeTasks = activeTasks.filter((item) => item !== record);
      resolveSettled();
    });

  queueTail = runPromise.then(
    () => undefined,
    () => undefined
  );

  return runPromise;
}

/**
 * Awaits all currently queued/in-flight desktop persistence and load tasks
 * directly via their exact Promises (no timer polling).
 *
 * If an awaited in-flight document load fails, throws so the exit flow keeps
 * the window open instead of persisting a partially reset document.
 */
export async function waitForDesktopPersistIdle(): Promise<void> {
  while (activeTasks.length > 0) {
    const snapshot = [...activeTasks];
    await Promise.all(snapshot.map((entry) => entry.settled));
    for (const entry of snapshot) {
      if (entry.kind === 'load') {
        const failure = entry.getLoadFailure();
        if (failure) {
          throw new Error(`[AppExit] Preceding document load failed: ${failure}`);
        }
      }
    }
  }
}

export function resetDesktopPersistenceQueueForTests(): void {
  queueTail = Promise.resolve();
  activeCount = 0;
  activeTasks = [];
}
