import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueArtboardPersistJob,
  getArtboardPersistQueueStats,
  resetArtboardPersistQueue,
} from '@/artboard/persistQueue';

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
        trigger: 'internal' | 'explicit' | 'autosave';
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

  it('promotes autosave above internal but keeps explicit as highest priority', async () => {
    let resolveFirst!: (value: boolean) => void;
    const executor = vi.fn(
      (job: {
        saveAs: boolean;
        writeMode: 'none' | 'dirty' | 'all';
        trigger: 'internal' | 'explicit' | 'autosave';
      }) => {
        if (!resolveFirst) {
          return new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(job.trigger === 'explicit');
      }
    );

    const firstPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'none', trigger: 'internal' },
      executor
    );
    const secondPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'dirty', trigger: 'autosave' },
      executor
    );
    const thirdPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'all', trigger: 'explicit' },
      executor
    );

    expect(getArtboardPersistQueueStats()).toMatchObject({
      running: true,
      hasPendingJob: true,
      pendingWriteMode: 'all',
    });

    resolveFirst(true);
    await Promise.all([firstPromise, secondPromise, thirdPromise]);

    expect(executor).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ writeMode: 'all', trigger: 'explicit' })
    );
  });

  it('reports queue stats for a burst of pending saves', async () => {
    let resolveFirst!: (value: boolean) => void;
    let runCount = 0;
    const executor = vi.fn(
      (job: {
        saveAs: boolean;
        writeMode: 'none' | 'dirty' | 'all';
        trigger: 'internal' | 'explicit' | 'autosave';
      }) => {
        runCount += 1;
        if (runCount === 1) {
          return new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(job.trigger === 'explicit');
      }
    );

    const firstPromise = enqueueArtboardPersistJob(
      { saveAs: false, writeMode: 'none', trigger: 'internal' },
      executor
    );
    const burstPromises = Array.from({ length: 7 }, (_, index) =>
      enqueueArtboardPersistJob(
        {
          saveAs: index === 6,
          writeMode: index >= 4 ? 'all' : 'none',
          trigger: index === 6 ? 'explicit' : 'internal',
        },
        executor
      )
    );

    expect(getArtboardPersistQueueStats()).toMatchObject({
      running: true,
      hasPendingJob: true,
      pendingResolverCount: 7,
      pendingWriteMode: 'all',
      enqueuedCount: 8,
      mergedCount: 6,
      executedCount: 1,
      maxPendingResolverCount: 7,
    });

    resolveFirst(true);
    await Promise.all([firstPromise, ...burstPromises]);

    expect(executor).toHaveBeenCalledTimes(2);
    expect(getArtboardPersistQueueStats()).toMatchObject({
      running: false,
      hasPendingJob: false,
      pendingResolverCount: 0,
      enqueuedCount: 8,
      mergedCount: 6,
      executedCount: 2,
      maxPendingResolverCount: 7,
    });
  });
});
