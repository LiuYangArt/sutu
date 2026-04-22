import { cloneProjectSnapshot } from '@/artboard/projectBridge';
import { type LayerImageLoadPayload, type ProjectDataV2 } from '@/platform/formats/types';

export interface CachedDesktopCanvasProjectData {
  projectData: ProjectDataV2;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}

const DESKTOP_SNAPSHOT_CACHE_LIMIT = 3;

const desktopSnapshotCache = new Map<string, ProjectDataV2>();
const desktopCanvasProjectCache = new Map<string, CachedDesktopCanvasProjectData>();

function createSnapshotCacheKey(boardPath: string, itemId: string): string {
  return `${boardPath}::${itemId}`;
}

function pruneCacheMap<T>(cache: Map<string, T>): void {
  while (cache.size > DESKTOP_SNAPSHOT_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    cache.delete(oldestKey);
  }
}

function cloneCachedCanvasProjectData(
  data: CachedDesktopCanvasProjectData
): CachedDesktopCanvasProjectData {
  return {
    projectData: cloneProjectSnapshot(data.projectData),
    layerImagePayloads: data.layerImagePayloads
      ? structuredClone(data.layerImagePayloads)
      : undefined,
    benchmarkSessionId: data.benchmarkSessionId,
  };
}

function touchCachedSnapshot(key: string, snapshot: ProjectDataV2): void {
  desktopSnapshotCache.delete(key);
  desktopSnapshotCache.set(key, cloneProjectSnapshot(snapshot));
  pruneCacheMap(desktopSnapshotCache);
}

function touchCachedCanvasProject(key: string, data: CachedDesktopCanvasProjectData): void {
  desktopCanvasProjectCache.delete(key);
  desktopCanvasProjectCache.set(key, cloneCachedCanvasProjectData(data));
  pruneCacheMap(desktopCanvasProjectCache);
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

export function getCachedDesktopCanvasProjectData(
  boardPath: string,
  itemId: string
): CachedDesktopCanvasProjectData | null {
  const key = createSnapshotCacheKey(boardPath, itemId);
  const cachedData = desktopCanvasProjectCache.get(key);
  if (!cachedData) {
    return null;
  }
  touchCachedCanvasProject(key, cachedData);
  return cloneCachedCanvasProjectData(cachedData);
}

export function primeDesktopManagedSnapshotCache(
  boardPath: string,
  itemId: string,
  snapshot: ProjectDataV2
): void {
  const key = createSnapshotCacheKey(boardPath, itemId);
  touchCachedSnapshot(key, snapshot);
  touchCachedCanvasProject(key, {
    projectData: snapshot,
    benchmarkSessionId: snapshot.benchmark?.sessionId,
  });
}

export function primeDesktopCanvasProjectDataCache(args: {
  boardPath: string;
  itemId: string;
  projectData: ProjectDataV2;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}): void {
  touchCachedCanvasProject(createSnapshotCacheKey(args.boardPath, args.itemId), {
    projectData: args.projectData,
    layerImagePayloads: args.layerImagePayloads,
    benchmarkSessionId: args.benchmarkSessionId,
  });
}

export function resetDesktopManagedSnapshotCache(): void {
  desktopSnapshotCache.clear();
  desktopCanvasProjectCache.clear();
}
