import type { ArtboardDesktopSnapshotWriteMode } from '@/artboard/types';

export type ArtboardPersistTrigger = 'explicit' | 'internal' | 'autosave';

interface ArtboardPersistJob {
  saveAs: boolean;
  writeMode: ArtboardDesktopSnapshotWriteMode;
  trigger: ArtboardPersistTrigger;
  resolvers: Array<(saved: boolean) => void>;
  rejecters: Array<(error: unknown) => void>;
}

export interface ArtboardPersistQueueStats {
  running: boolean;
  hasPendingJob: boolean;
  pendingResolverCount: number;
  pendingWriteMode: ArtboardDesktopSnapshotWriteMode | null;
  enqueuedCount: number;
  mergedCount: number;
  executedCount: number;
  maxPendingResolverCount: number;
}

let pendingPersistJob: ArtboardPersistJob | null = null;
let persistRunning = false;
let persistQueueStats: Omit<
  ArtboardPersistQueueStats,
  'running' | 'hasPendingJob' | 'pendingResolverCount' | 'pendingWriteMode'
> = {
  enqueuedCount: 0,
  mergedCount: 0,
  executedCount: 0,
  maxPendingResolverCount: 0,
};

function snapshotPersistQueueStats(): ArtboardPersistQueueStats {
  return {
    running: persistRunning,
    hasPendingJob: pendingPersistJob !== null,
    pendingResolverCount: pendingPersistJob?.resolvers.length ?? 0,
    pendingWriteMode: pendingPersistJob?.writeMode ?? null,
    ...persistQueueStats,
  };
}

function updateMaxPendingResolverCount(): void {
  const pendingResolverCount = pendingPersistJob?.resolvers.length ?? 0;
  if (pendingResolverCount > persistQueueStats.maxPendingResolverCount) {
    persistQueueStats.maxPendingResolverCount = pendingResolverCount;
  }
}

function mergePersistTrigger(
  current: ArtboardPersistTrigger,
  next: ArtboardPersistTrigger
): ArtboardPersistTrigger {
  if (current === 'explicit' || next === 'explicit') {
    return 'explicit';
  }
  if (current === 'autosave' || next === 'autosave') {
    return 'autosave';
  }
  return 'internal';
}

function mergePersistJob(
  current: ArtboardPersistJob | null,
  next: Pick<ArtboardPersistJob, 'saveAs' | 'writeMode' | 'trigger'>,
  resolve: (saved: boolean) => void,
  reject: (error: unknown) => void
): ArtboardPersistJob {
  if (!current) {
    pendingPersistJob = {
      ...next,
      resolvers: [resolve],
      rejecters: [reject],
    };
    updateMaxPendingResolverCount();
    return pendingPersistJob;
  }

  current.saveAs = current.saveAs || next.saveAs;
  if (next.writeMode === 'all' || current.writeMode === 'all') {
    current.writeMode = 'all';
  } else if (next.writeMode === 'dirty' || current.writeMode === 'dirty') {
    current.writeMode = 'dirty';
  } else {
    current.writeMode = 'none';
  }
  current.trigger = mergePersistTrigger(current.trigger, next.trigger);
  current.resolvers.push(resolve);
  current.rejecters.push(reject);
  persistQueueStats.mergedCount += 1;
  updateMaxPendingResolverCount();
  return current;
}

function settlePersistJob(job: ArtboardPersistJob, result: boolean): void {
  for (const resolve of job.resolvers) {
    resolve(result);
  }
}

function rejectPersistJob(job: ArtboardPersistJob, error: unknown): void {
  for (const reject of job.rejecters) {
    reject(error);
  }
}

export async function enqueueArtboardPersistJob(
  options: Pick<ArtboardPersistJob, 'saveAs' | 'writeMode' | 'trigger'>,
  executor: (
    options: Pick<ArtboardPersistJob, 'saveAs' | 'writeMode' | 'trigger'>
  ) => Promise<boolean>
): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    persistQueueStats.enqueuedCount += 1;
    pendingPersistJob = mergePersistJob(pendingPersistJob, options, resolve, reject);
    void runNextPersistJob(executor);
  });
}

async function runNextPersistJob(
  executor: (
    options: Pick<ArtboardPersistJob, 'saveAs' | 'writeMode' | 'trigger'>
  ) => Promise<boolean>
): Promise<void> {
  if (persistRunning || !pendingPersistJob) {
    return;
  }

  const job = pendingPersistJob;
  pendingPersistJob = null;
  persistRunning = true;
  persistQueueStats.executedCount += 1;

  try {
    const result = await executor({
      saveAs: job.saveAs,
      writeMode: job.writeMode,
      trigger: job.trigger,
    });
    settlePersistJob(job, result);
  } catch (error) {
    rejectPersistJob(job, error);
  } finally {
    persistRunning = false;
    if (pendingPersistJob) {
      void runNextPersistJob(executor);
    }
  }
}

export function getArtboardPersistQueueStats(): ArtboardPersistQueueStats {
  return snapshotPersistQueueStats();
}

export function resetArtboardPersistQueue(): void {
  pendingPersistJob = null;
  persistRunning = false;
  persistQueueStats = {
    enqueuedCount: 0,
    mergedCount: 0,
    executedCount: 0,
    maxPendingResolverCount: 0,
  };
}
