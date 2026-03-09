import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueWebDraftSave, resetWebDraftSaveQueue } from '../webDraftSaveQueue';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

describe('webDraftSaveQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetWebDraftSaveQueue();
  });

  afterEach(() => {
    resetWebDraftSaveQueue();
    vi.useRealTimers();
  });

  it('schedules background saves asynchronously', async () => {
    const executor = vi.fn().mockResolvedValue(true);

    const savePromise = enqueueWebDraftSave(
      {
        force: false,
        trigger: 'idle',
        schedule: 'background',
      },
      executor
    );

    expect(executor).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();

    await expect(savePromise).resolves.toBe(true);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith({
      force: undefined,
      trigger: 'idle',
    });
  });

  it('merges follow-up requests and upgrades to immediate flush after the current save', async () => {
    const first = createDeferred<boolean>();
    const executor = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(true);

    const firstPromise = enqueueWebDraftSave(
      {
        force: false,
        trigger: 'idle',
        schedule: 'background',
      },
      executor
    );

    await vi.runAllTimersAsync();
    expect(executor).toHaveBeenCalledTimes(1);

    const secondPromise = enqueueWebDraftSave(
      {
        force: true,
        trigger: 'flush',
        schedule: 'immediate',
      },
      executor
    );

    expect(executor).toHaveBeenCalledTimes(1);

    first.resolve(false);
    await expect(firstPromise).resolves.toBe(false);

    await vi.runAllTimersAsync();

    await expect(secondPromise).resolves.toBe(true);
    expect(executor).toHaveBeenCalledTimes(2);
    expect(executor).toHaveBeenLastCalledWith({
      force: true,
      trigger: 'flush',
    });
  });
});
