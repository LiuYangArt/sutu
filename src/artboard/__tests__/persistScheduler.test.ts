import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPersistLane } from '@/artboard/persist/persistScheduler';

describe('persistScheduler lane', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces requests and folds requests made during a run into one more run', async () => {
    let release: () => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const lane = createPersistLane({ run, retryDelaysMs: [], onError: vi.fn() });

    lane.request({ debounceMs: 400 });
    lane.request({ debounceMs: 400 });
    await vi.advanceTimersByTimeAsync(399);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(lane.isIdle()).toBe(false);

    lane.request();
    lane.request();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(lane.isIdle()).toBe(true);
  });

  it('rejects flush on failure and retries with back-off until a run succeeds', async () => {
    const run = vi
      .fn<[], Promise<void>>()
      .mockRejectedValueOnce(new Error('write 1'))
      .mockRejectedValueOnce(new Error('write 2'))
      .mockResolvedValue(undefined);
    const onError = vi.fn();
    const lane = createPersistLane({ run, retryDelaysMs: [1000, 2000], onError });

    await expect(lane.flush()).rejects.toThrow('write 1');
    expect(onError).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    await expect(lane.flush()).resolves.toBeUndefined();
  });

  it('drops pending timers on cancel', async () => {
    const run = vi.fn(async () => undefined);
    const lane = createPersistLane({ run, retryDelaysMs: [], onError: vi.fn() });
    lane.request({ debounceMs: 400 });
    lane.cancelPending();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).not.toHaveBeenCalled();
  });
});
