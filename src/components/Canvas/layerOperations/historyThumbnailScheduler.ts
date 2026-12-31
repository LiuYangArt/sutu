import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';

export type HistoryThumbnailDirection = 'undo' | 'redo';

type IdleWindow = Window &
  typeof globalThis & {
    requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

interface ThumbnailTask {
  layerId: string;
  direction: HistoryThumbnailDirection | 'clear';
  run: () => void;
}

const pendingTasks = new Map<string, ThumbnailTask>();
let scheduledHandle: number | ReturnType<typeof setTimeout> | null = null;
let scheduledWithIdleCallback = false;

function taskKey(direction: ThumbnailTask['direction'], layerId: string): string {
  return `${getDocumentSessionEpoch()}:${direction}:${layerId}`;
}

function drainPendingTasks(): void {
  scheduledHandle = null;
  scheduledWithIdleCallback = false;
  const tasks = Array.from(pendingTasks.values());
  pendingTasks.clear();
  for (const task of tasks) {
    task.run();
  }
}

function scheduleDrain(): void {
  if (scheduledHandle !== null) return;
  const idleWindow = globalThis.window as IdleWindow | undefined;
  if (idleWindow?.requestIdleCallback) {
    scheduledWithIdleCallback = true;
    scheduledHandle = idleWindow.requestIdleCallback(drainPendingTasks, { timeout: 500 });
    return;
  }
  scheduledHandle = setTimeout(drainPendingTasks, 0);
}

export function scheduleHistoryThumbnail(task: ThumbnailTask): void {
  pendingTasks.set(taskKey(task.direction, task.layerId), task);
  scheduleDrain();
}

export function flushHistoryThumbnailTasksForTest(): void {
  if (scheduledHandle !== null) {
    const idleWindow = globalThis.window as IdleWindow | undefined;
    if (scheduledWithIdleCallback && idleWindow?.cancelIdleCallback) {
      idleWindow.cancelIdleCallback(scheduledHandle as number);
    } else if (!scheduledWithIdleCallback) {
      clearTimeout(scheduledHandle as ReturnType<typeof setTimeout>);
    }
  }
  drainPendingTasks();
}

export function resetHistoryThumbnailSchedulerForTest(): void {
  pendingTasks.clear();
  if (scheduledHandle !== null) {
    const idleWindow = globalThis.window as IdleWindow | undefined;
    if (scheduledWithIdleCallback && idleWindow?.cancelIdleCallback) {
      idleWindow.cancelIdleCallback(scheduledHandle as number);
    } else if (!scheduledWithIdleCallback) {
      clearTimeout(scheduledHandle as ReturnType<typeof setTimeout>);
    }
  }
  scheduledHandle = null;
  scheduledWithIdleCallback = false;
}
