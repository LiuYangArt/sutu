import { documentTarget, prepareWrite } from '@/document/transactions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetReturnRuntimeForTests, runCaptureExclusive } from '@/artboard/returnRuntime';
import { waitForPersistIdle } from '@/appExitSaveWait';
import { useAppExitStore } from '@/stores/appExit';
import {
  enqueueDesktopPersistTask,
  resetDesktopPersistenceQueueForTests,
} from '@/stores/desktopPersistenceQueue';
import { useFileStore } from '@/stores/file';

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
}

describe('waitForPersistIdle and desktop persistence queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetReturnRuntimeForTests();
    resetDesktopPersistenceQueueForTests();
    useAppExitStore.getState().reset();
    useFileStore.setState({ isSaving: false, isLoading: false });
  });

  afterEach(() => {
    useAppExitStore.getState().reset();
    useFileStore.setState({ isSaving: false, isLoading: false });
    resetDesktopPersistenceQueueForTests();
    resetReturnRuntimeForTests();
    vi.useRealTimers();
  });

  it('resolves immediately when persistence is already idle', async () => {
    const promise = waitForPersistIdle();

    await expect(promise).resolves.toBeUndefined();
  });

  it('blocks exit until the active document writer releases its lease', async () => {
    const writer = prepareWrite(
      {
        ...documentTarget(),
        layerId: 'a',
        selectionGeneration: 0,
        expectedSelectionRevision: null,
      },
      () => true
    );
    expect(writer).toBeTruthy();
    const done = vi.fn();
    try {
      const wait = waitForPersistIdle(50).then(done);
      await vi.advanceTimersByTimeAsync(200);
      expect(done).not.toHaveBeenCalled();
      writer?.abort();
      await vi.advanceTimersByTimeAsync(50);
      await wait;
      expect(done).toHaveBeenCalledOnce();
    } finally {
      writer?.abort();
    }
  });

  it('waits until an active file save finishes', async () => {
    useFileStore.setState({ isSaving: true });
    let resolved = false;

    const promise = waitForPersistIdle(100).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(300);
    await flushMicrotasks();
    expect(resolved).toBe(false);

    useFileStore.setState({ isSaving: false });
    await vi.advanceTimersByTimeAsync(100);

    await promise;
    expect(resolved).toBe(true);
  });

  it('waits until a canvas capture finishes', async () => {
    let finishCapture: () => void = () => undefined;
    void runCaptureExclusive(
      () =>
        new Promise<void>((resolve) => {
          finishCapture = resolve;
        })
    );
    let resolved = false;
    const promise = waitForPersistIdle(100).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false);

    finishCapture();
    await vi.advanceTimersByTimeAsync(100);
    await promise;
    expect(resolved).toBe(true);
  });

  it('awaits in-flight desktop autosave directly without 100ms timer polling', async () => {
    let finishScheduled!: () => void;
    const scheduledPromise = enqueueDesktopPersistTask(
      'autosave',
      () =>
        new Promise<boolean>((resolve) => {
          finishScheduled = () => resolve(true);
        }),
      { skippedValue: false }
    );

    let waitResolved = false;
    const waitPromise = waitForPersistIdle(100).then(() => {
      waitResolved = true;
    });

    await flushMicrotasks();
    expect(waitResolved).toBe(false);

    // Resolve the in-flight autosave without advancing any fake timers.
    finishScheduled();
    await scheduledPromise;
    await waitPromise;
    expect(waitResolved).toBe(true);
  });

  it('serializes in-flight scheduled autosave before exit autosave and skips new scheduled ticks while exiting', async () => {
    const order: string[] = [];
    let releaseScheduled!: () => void;
    let markScheduledStarted!: () => void;
    const scheduledStarted = new Promise<void>((resolve) => {
      markScheduledStarted = resolve;
    });

    const scheduled = enqueueDesktopPersistTask(
      'autosave',
      async () => {
        order.push('scheduled:start');
        markScheduledStarted();
        await new Promise<void>((resolve) => {
          releaseScheduled = resolve;
        });
        order.push('scheduled:end');
        return true;
      },
      { skippedValue: false }
    );

    await scheduledStarted;

    // Enter app exit saving phase while scheduled autosave is still in flight.
    useAppExitStore.getState().setSaving();

    // A newly triggered scheduled autosave must be skipped immediately without entering the queue.
    const skipped = await enqueueDesktopPersistTask(
      'autosave',
      async () => {
        order.push('scheduled-2:should-not-run');
        return true;
      },
      { skippedValue: false }
    );
    expect(skipped).toBe(false);

    const exitSave = enqueueDesktopPersistTask('exit-autosave', async () => {
      order.push('exit:start');
      order.push('exit:end');
      return true;
    });

    await flushMicrotasks();
    expect(order).toEqual(['scheduled:start']);

    releaseScheduled();
    await Promise.all([scheduled, exitSave]);
    expect(order).toEqual(['scheduled:start', 'scheduled:end', 'exit:start', 'exit:end']);
  });

  it('rejects waitForPersistIdle when an in-flight document load fails', async () => {
    let failLoad!: () => void;
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => {
      markLoadStarted = resolve;
    });
    const loadPromise = enqueueDesktopPersistTask('load', async ({ markLoadFailure }) => {
      markLoadStarted();
      await new Promise<void>((resolve) => {
        failLoad = resolve;
      });
      markLoadFailure('corrupted PSD stream');
      return false;
    });

    await loadStarted;
    const waitPromise = waitForPersistIdle(100);
    failLoad();
    await loadPromise;

    await expect(waitPromise).rejects.toThrow('corrupted PSD stream');
  });
});
