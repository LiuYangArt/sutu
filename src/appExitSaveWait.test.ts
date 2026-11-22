import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetReturnRuntimeForTests, runCaptureExclusive } from '@/artboard/returnRuntime';
import { waitForPersistIdle } from '@/appExitSaveWait';
import { useFileStore } from '@/stores/file';

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
}

describe('waitForPersistIdle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetReturnRuntimeForTests();
    useFileStore.setState({ isSaving: false, isLoading: false });
  });

  afterEach(() => {
    useFileStore.setState({ isSaving: false, isLoading: false });
    resetReturnRuntimeForTests();
    vi.useRealTimers();
  });

  it('resolves immediately when persistence is already idle', async () => {
    const promise = waitForPersistIdle();

    await expect(promise).resolves.toBeUndefined();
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
});
