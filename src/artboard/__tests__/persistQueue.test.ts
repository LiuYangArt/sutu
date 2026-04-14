import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueArtboardPersistJob, resetArtboardPersistQueue } from '@/artboard/persistQueue';

describe('persistQueue', () => {
  afterEach(() => {
    resetArtboardPersistQueue();
  });

  it('serializes overlapping persist jobs and coalesces queued write mode', async () => {
    const events: string[] = [];
    let resolveFirst!: (value: boolean) => void;
    let runCount = 0;
    const executor = vi.fn(
      (job: {
        saveAs: boolean;
        writeMode: 'none' | 'dirty' | 'all';
        trigger: 'internal' | 'explicit';
      }) => {
        runCount += 1;
        events.push(`run:${runCount}:${job.writeMode}:${job.trigger}`);
        if (runCount === 1) {
          return new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(true);
      }
    );

    const firstPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'none', trigger: 'internal' },
      executor
    );
    const secondPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'all', trigger: 'explicit' },
      executor
    );

    expect(events).toEqual(['run:1:none:internal']);
    expect(executor).toHaveBeenCalledTimes(1);

    resolveFirst(true);
    await firstPromise;
    await secondPromise;

    expect(executor).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['run:1:none:internal', 'run:2:all:explicit']);
  });
});
