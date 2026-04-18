import { cloneProjectSnapshot, loadProjectSnapshotFromDesktopPath } from '@/artboard/projectBridge';
import {
  isSutuBoardPath,
  loadManagedSnapshotFromSutuBoard,
  loadManagedSnapshotTransportFromSutuBoard,
} from '@/artboard/persistence';
import type { ArtboardItemV1 } from '@/artboard/types';
import {
  toUint8Array,
  type LayerImageLoadPayload,
  type ProjectDataV2,
} from '@/platform/formats/types';

type SnapshotPrefetchSchedule = 'background' | 'immediate';

type IdleWindow = Window &
  typeof globalThis & {
    cancelIdleCallback?: (handle: number) => void;
    requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
  };

export interface CachedDesktopCanvasProjectData {
  projectData: ProjectDataV2;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}

const DESKTOP_SNAPSHOT_CACHE_LIMIT = 3;

const desktopSnapshotCache = new Map<string, ProjectDataV2>();
const desktopCanvasProjectCache = new Map<string, CachedDesktopCanvasProjectData>();
const desktopSnapshotInflight = new Map<string, Promise<ProjectDataV2 | null>>();
const desktopCanvasProjectInflight = new Map<
  string,
  Promise<CachedDesktopCanvasProjectData | null>
>();

function getIdleWindow(): IdleWindow | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window as IdleWindow;
}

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

function hasProjectSnapshotRasterPayload(projectData: ProjectDataV2): boolean {
  return projectData.layers.some((layer) => (toUint8Array(layer.layerPngBytes)?.length ?? 0) > 0);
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

async function loadDesktopCanvasProjectData(args: {
  boardPath: string;
  item: ArtboardItemV1;
}): Promise<CachedDesktopCanvasProjectData | null> {
  if (args.item.source.ownership !== 'managed') {
    return null;
  }
  if (isSutuBoardPath(args.boardPath)) {
    const transport = await loadManagedSnapshotTransportFromSutuBoard(args.boardPath, args.item.id);
    if (!transport) {
      return null;
    }
    return {
      projectData: transport.projectShell,
      layerImagePayloads: transport.rasterLayers,
      benchmarkSessionId: transport.projectShell.benchmark?.sessionId,
    };
  }
  if (!args.item.source.path) {
    return null;
  }
  const projectData = await loadProjectSnapshotFromDesktopPath(args.item.source.path);
  return {
    projectData,
    benchmarkSessionId: projectData.benchmark?.sessionId,
  };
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

export async function prefetchDesktopCanvasProjectData(args: {
  boardPath: string;
  item: ArtboardItemV1;
  schedule?: SnapshotPrefetchSchedule;
}): Promise<CachedDesktopCanvasProjectData | null> {
  const cachedProjectData = getCachedDesktopCanvasProjectData(args.boardPath, args.item.id);
  if (cachedProjectData) {
    return cachedProjectData;
  }

  const key = createSnapshotCacheKey(args.boardPath, args.item.id);
  const inflight = desktopCanvasProjectInflight.get(key);
  if (inflight) {
    return await inflight.then((data) => (data ? cloneCachedCanvasProjectData(data) : null));
  }

  const request = scheduleSnapshotTask(args.schedule ?? 'background', async () => {
    const projectData = await loadDesktopCanvasProjectData(args);
    if (!projectData) {
      return null;
    }
    primeDesktopCanvasProjectDataCache({
      boardPath: args.boardPath,
      itemId: args.item.id,
      projectData: projectData.projectData,
      layerImagePayloads: projectData.layerImagePayloads,
      benchmarkSessionId: projectData.benchmarkSessionId,
    });
    if (hasProjectSnapshotRasterPayload(projectData.projectData)) {
      primeDesktopManagedSnapshotCache(args.boardPath, args.item.id, projectData.projectData);
    }
    return cloneCachedCanvasProjectData(projectData);
  });

  desktopCanvasProjectInflight.set(key, request);
  try {
    const projectData = await request;
    return projectData ? cloneCachedCanvasProjectData(projectData) : null;
  } finally {
    desktopCanvasProjectInflight.delete(key);
  }
}

export function resetDesktopManagedSnapshotCache(): void {
  desktopSnapshotCache.clear();
  desktopCanvasProjectCache.clear();
  desktopSnapshotInflight.clear();
  desktopCanvasProjectInflight.clear();
}
