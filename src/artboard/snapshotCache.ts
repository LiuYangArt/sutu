import { cloneProjectSnapshot, loadProjectSnapshotFromDesktopPath } from '@/artboard/projectBridge';
import { isSutuBoardPath, loadManagedSnapshotFromSutuBoard } from '@/artboard/persistence';
import type { ArtboardItemV1 } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

type SnapshotPrefetchSchedule = 'background' | 'immediate';

type IdleWindow = Window &
  typeof globalThis & {
    cancelIdleCallback?: (handle: number) => void;
    requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
  };

const DESKTOP_SNAPSHOT_CACHE_LIMIT = 3;

const desktopSnapshotCache = new Map<string, ProjectDataV2>();
const desktopSnapshotInflight = new Map<string, Promise<ProjectDataV2 | null>>();

function getIdleWindow(): IdleWindow | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window as IdleWindow;
}

function createSnapshotCacheKey(boardPath: string, itemId: string): string {
  return `${boardPath}::${itemId}`;
}

function touchCachedSnapshot(key: string, snapshot: ProjectDataV2): void {
  desktopSnapshotCache.delete(key);
  desktopSnapshotCache.set(key, cloneProjectSnapshot(snapshot));
  while (desktopSnapshotCache.size > DESKTOP_SNAPSHOT_CACHE_LIMIT) {
    const oldestKey = desktopSnapshotCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    desktopSnapshotCache.delete(oldestKey);
  }
}

function scheduleSnapshotTask<T>(
  schedule: SnapshotPrefetchSchedule,
  task: () => Promise<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      void task().then(resolve).catch(reject);
    };

    if (typeof window === 'undefined' || schedule === 'immediate') {
      run();
      return;
    }

    const idleWindow = getIdleWindow();
    if (typeof idleWindow?.requestIdleCallback === 'function') {
      idleWindow.requestIdleCallback(() => run(), { timeout: 300 });
      return;
    }

    window.setTimeout(run, 16);
  });
}

async function loadDesktopManagedSnapshot(args: {
  boardPath: string;
  item: ArtboardItemV1;
}): Promise<ProjectDataV2 | null> {
  if (args.item.source.ownership !== 'managed') {
    return null;
  }
  if (isSutuBoardPath(args.boardPath)) {
    return await loadManagedSnapshotFromSutuBoard(args.boardPath, args.item.id);
  }
  if (!args.item.source.path) {
    return null;
  }
  return await loadProjectSnapshotFromDesktopPath(args.item.source.path);
}

export function getCachedDesktopManagedSnapshot(
  boardPath: string,
  itemId: string
): ProjectDataV2 | null {
  const key = createSnapshotCacheKey(boardPath, itemId);
  const cachedSnapshot = desktopSnapshotCache.get(key);
  if (!cachedSnapshot) {
    return null;
  }
  touchCachedSnapshot(key, cachedSnapshot);
  return cloneProjectSnapshot(cachedSnapshot);
}

export function primeDesktopManagedSnapshotCache(
  boardPath: string,
  itemId: string,
  snapshot: ProjectDataV2
): void {
  touchCachedSnapshot(createSnapshotCacheKey(boardPath, itemId), snapshot);
}

export async function prefetchDesktopManagedSnapshot(args: {
  boardPath: string;
  item: ArtboardItemV1;
  schedule?: SnapshotPrefetchSchedule;
}): Promise<ProjectDataV2 | null> {
  const cachedSnapshot = getCachedDesktopManagedSnapshot(args.boardPath, args.item.id);
  if (cachedSnapshot) {
    return cachedSnapshot;
  }

  const key = createSnapshotCacheKey(args.boardPath, args.item.id);
  const inflight = desktopSnapshotInflight.get(key);
  if (inflight) {
    return await inflight.then((snapshot) => (snapshot ? cloneProjectSnapshot(snapshot) : null));
  }

  const request = scheduleSnapshotTask(args.schedule ?? 'background', async () => {
    const snapshot = await loadDesktopManagedSnapshot(args);
    if (snapshot) {
      primeDesktopManagedSnapshotCache(args.boardPath, args.item.id, snapshot);
    }
    return snapshot ? cloneProjectSnapshot(snapshot) : null;
  });

  desktopSnapshotInflight.set(key, request);
  try {
    const snapshot = await request;
    return snapshot ? cloneProjectSnapshot(snapshot) : null;
  } finally {
    desktopSnapshotInflight.delete(key);
  }
}

export function resetDesktopManagedSnapshotCache(): void {
  desktopSnapshotCache.clear();
  desktopSnapshotInflight.clear();
}
