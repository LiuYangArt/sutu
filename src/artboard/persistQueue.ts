import type { ArtboardDesktopSnapshotWriteMode } from '@/artboard/types';

export type ArtboardPersistTrigger = 'explicit' | 'internal';

interface ArtboardPersistJob {
  saveAs: boolean;
  writeMode: ArtboardDesktopSnapshotWriteMode;
  trigger: ArtboardPersistTrigger;
  resolvers: Array<(saved: boolean) => void>;
  rejecters: Array<(error: unknown) => void>;
}

let pendingPersistJob: ArtboardPersistJob | null = null;
let persistRunning = false;

function mergePersistJob(
  current: ArtboardPersistJob | null,
  next: Pick<ArtboardPersistJob, 'saveAs' | 'writeMode' | 'trigger'>,
  resolve: (saved: boolean) => void,
  reject: (error: unknown) => void
): ArtboardPersistJob {
  if (!current) {
    return {
      ...next,
      resolvers: [resolve],
      rejecters: [reject],
    };
  }

  current.saveAs = current.saveAs || next.saveAs;
  if (next.writeMode === 'all' || current.writeMode === 'all') {
    current.writeMode = 'all';
  } else if (next.writeMode === 'dirty' || current.writeMode === 'dirty') {
    current.writeMode = 'dirty';
  } else {
    current.writeMode = 'none';
  }
  if (next.trigger === 'explicit') {
    current.trigger = 'explicit';
  }
  current.resolvers.push(resolve);
  current.rejecters.push(reject);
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

export function resetArtboardPersistQueue(): void {
  pendingPersistJob = null;
  persistRunning = false;
}
