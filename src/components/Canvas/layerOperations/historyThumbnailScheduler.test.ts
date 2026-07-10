import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushHistoryThumbnailTasksForTest,
  resetHistoryThumbnailSchedulerForTest,
  scheduleHistoryThumbnail,
} from './historyThumbnailScheduler';

describe('historyThumbnailScheduler', () => {
  afterEach(() => {
    resetHistoryThumbnailSchedulerForTest();
    vi.unstubAllGlobals();
  });

  it('defers thumbnail work until the scheduler is flushed', () => {
    const run = vi.fn();

    scheduleHistoryThumbnail({ direction: 'undo', layerId: 'layer-a', run });

    expect(run).not.toHaveBeenCalled();
    flushHistoryThumbnailTasksForTest();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('coalesces repeated work for the same direction and layer', () => {
    const first = vi.fn();
    const latest = vi.fn();

    scheduleHistoryThumbnail({ direction: 'redo', layerId: 'layer-a', run: first });
    scheduleHistoryThumbnail({ direction: 'redo', layerId: 'layer-a', run: latest });
    flushHistoryThumbnailTasksForTest();

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
  });

  it('keeps undo and redo tasks independent', () => {
    const undo = vi.fn();
    const redo = vi.fn();

    scheduleHistoryThumbnail({ direction: 'undo', layerId: 'layer-a', run: undo });
    scheduleHistoryThumbnail({ direction: 'redo', layerId: 'layer-a', run: redo });
    flushHistoryThumbnailTasksForTest();

    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);
  });
});
