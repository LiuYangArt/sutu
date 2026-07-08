import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetArtboardPersistQueue } from '@/artboard/persistQueue';
import { waitForPersistIdle } from '@/appExitSaveWait';
import { useFileStore } from '@/stores/file';

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
}

describe('waitForPersistIdle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetArtboardPersistQueue();
    useFileStore.setState({ isSaving: false, isLoading: false });
  });

  afterEach(() => {
    useFileStore.setState({ isSaving: false, isLoading: false });
    resetArtboardPersistQueue();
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
});
