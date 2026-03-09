import type { WebDraftSaveTrigger } from './file';

export type WebDraftSaveScheduleMode = 'background' | 'immediate';

export interface EnqueueWebDraftSaveOptions {
  force: boolean;
  trigger: WebDraftSaveTrigger;
  schedule: WebDraftSaveScheduleMode;
}

interface WebDraftSaveJob extends EnqueueWebDraftSaveOptions {
  resolvers: Array<(saved: boolean) => void>;
  rejecters: Array<(error: unknown) => void>;
}

type IdleWindow = Window &
  typeof globalThis & {
    cancelIdleCallback?: (handle: number) => void;
    requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
  };

type ScheduledTask =
  | {
      kind: 'timeout';
      handle: number;
    }
  | {
      kind: 'idle';
      handle: number;
    };

let pendingJob: WebDraftSaveJob | null = null;
let running = false;
let scheduledTask: ScheduledTask | null = null;

function getIdleWindow(): IdleWindow | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window as IdleWindow;
}

function cancelScheduledTask(): void {
  if (!scheduledTask) {
    return;
  }
  if (scheduledTask.kind === 'idle') {
    getIdleWindow()?.cancelIdleCallback?.(scheduledTask.handle);
  } else if (typeof window !== 'undefined') {
    window.clearTimeout(scheduledTask.handle);
  }
  scheduledTask = null;
}

function scheduleTask(mode: WebDraftSaveScheduleMode, callback: () => void): void {
  cancelScheduledTask();
  if (typeof window === 'undefined') {
    callback();
    return;
  }
  if (mode === 'background') {
    const idleWindow = getIdleWindow();
    if (typeof idleWindow?.requestIdleCallback === 'function') {
      scheduledTask = {
        kind: 'idle',
        handle: idleWindow.requestIdleCallback(
          () => {
            scheduledTask = null;
            callback();
          },
          { timeout: 300 }
        ),
      };
      return;
    }
    scheduledTask = {
      kind: 'timeout',
      handle: window.setTimeout(() => {
        scheduledTask = null;
        callback();
      }, 16),
    };
    return;
  }

  scheduledTask = {
    kind: 'timeout',
    handle: window.setTimeout(() => {
      scheduledTask = null;
      callback();
    }, 0),
  };
}

function mergeJob(
  current: WebDraftSaveJob | null,
  next: EnqueueWebDraftSaveOptions,
  resolve: (saved: boolean) => void,
  reject: (error: unknown) => void
): WebDraftSaveJob {
  if (!current) {
    return {
      ...next,
      resolvers: [resolve],
      rejecters: [reject],
    };
  }

  current.force = current.force || next.force;
  if (next.schedule === 'immediate') {
    current.schedule = 'immediate';
  }
  current.trigger = current.force ? current.trigger : next.trigger;
  if (next.force) {
    current.trigger = next.trigger;
  }
  current.resolvers.push(resolve);
  current.rejecters.push(reject);
  return current;
}

function settleJob(job: WebDraftSaveJob, result: boolean): void {
  for (const resolve of job.resolvers) {
    resolve(result);
  }
}

function rejectJob(job: WebDraftSaveJob, error: unknown): void {
  for (const reject of job.rejecters) {
    reject(error);
  }
}

function schedulePendingJob(
  job: WebDraftSaveJob,
  executor: (options: { force?: boolean; trigger: WebDraftSaveTrigger }) => Promise<boolean>
): void {
  scheduleTask(job.schedule, () => {
    void runNextJob(executor);
  });
}

async function runNextJob(
  executor: (options: { force?: boolean; trigger: WebDraftSaveTrigger }) => Promise<boolean>
): Promise<void> {
  if (running || !pendingJob) {
    return;
  }

  const job = pendingJob;
  pendingJob = null;
  running = true;

  try {
    const result = await executor({
      force: job.force || undefined,
      trigger: job.trigger,
    });
    settleJob(job, result);
  } catch (error) {
    rejectJob(job, error);
  } finally {
    running = false;
    const nextJob: WebDraftSaveJob | null = pendingJob;
    if (nextJob) {
      schedulePendingJob(nextJob, executor);
    }
  }
}

export function enqueueWebDraftSave(
  options: EnqueueWebDraftSaveOptions,
  executor: (options: { force?: boolean; trigger: WebDraftSaveTrigger }) => Promise<boolean>
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    pendingJob = mergeJob(pendingJob, options, resolve, reject);
    const nextJob: WebDraftSaveJob = pendingJob;
    if (running) {
      return;
    }

    schedulePendingJob(nextJob, executor);
  });
}

export function resetWebDraftSaveQueue(): void {
  cancelScheduledTask();
  pendingJob = null;
  running = false;
}
