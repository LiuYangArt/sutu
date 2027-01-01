import { it, expect, vi, afterEach } from 'vitest';
import { checkpointScheduler } from './checkpointRetry';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it('bounds failures and supersedes retries across document switches', async () => {
  vi.useFakeTimers();
  const save = vi.fn(async () => false);
  const exhausted = vi.fn();
  const s = checkpointScheduler(save, exhausted);
  s.schedule();
  await vi.advanceTimersByTimeAsync(10);
  bumpDocumentSessionEpoch();
  await vi.runAllTimersAsync();
  await s.wait();
  expect(save).toHaveBeenCalledTimes(1);
  expect(exhausted).not.toHaveBeenCalled();
  save.mockClear();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  s.schedule();
  await vi.runAllTimersAsync();
  await s.wait();
  expect(save).toHaveBeenCalledTimes(4);
  expect(exhausted).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Retry budget exhausted'));
});
it('coalesces queued edits and stops on the first confirmed checkpoint', async () => {
  vi.useFakeTimers();
  const save = vi.fn(async () => true).mockRejectedValueOnce(Error('disk'));
  const s = checkpointScheduler(save);
  s.schedule();
  s.schedule();
  await vi.runAllTimersAsync();
  await s.wait();
  expect(save).toHaveBeenCalledTimes(2);
});
