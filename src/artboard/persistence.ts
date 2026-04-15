import {
  appConfigDir,
  exists,
  getRuntimeAdapterKind,
  invoke,
  join,
  mkdir,
  readTextFile,
  writeTextFile,
} from '@/platform/adapter';
import type { LayerImageLoadPayload, ProjectDataV2 } from '@/platform/formats/types';
import {
  cloneProjectSnapshot,
  loadProjectSnapshotFromDesktopPath,
  saveProjectSnapshotToTarget,
} from '@/artboard/projectBridge';
import type {
  ArtboardDesktopPathLayout,
  ArtboardDocumentV1,
  ArtboardLinkedSessionState,
  ArtboardRuntimeBoardState,
  ArtboardRuntimePreviewEntry,
  PersistedArtboardLinkedSessionV1,
  PersistedArtboardSessionV1,
  SaveDesktopBoardRuntimeOptions,
  LoadDesktopBoardRuntimeOptions,
} from '@/artboard/types';
import { logArtboardPerf, startArtboardPerf } from '@/artboard/perf';
import {
  buildSutuBoardSaveRequest,
  type SutuBoardSaveRequestPayload,
  type SutuPreviewPayload,
} from '@/artboard/sutuSavePayload';
import { bytesToDataUrl, createEmptyBoard, resolvePreviewDataUrl } from '@/artboard/utils';
import { saveSutuCheckpoint } from '@/artboard/sutuCheckpoints';

const ARTBOARD_DB_NAME = 'sutu-artboards';
const ARTBOARD_DB_VERSION = 1;
const BOARDS_STORE = 'boards';
const OBJECTS_STORE = 'objects';
const SESSION_STORAGE_KEY = 'sutu.artboard.session.v1';
const lastObservedSutuFileSizes = new Map<string, number>();

interface PersistedWebBoardRecord {
  id: string;
  board: ArtboardDocumentV1;
  updatedAtMs: number;
}

interface PersistedWebObjectRecord {
  id: string;
  objectType: 'canvas';
  project: ProjectDataV2;
  updatedAtMs: number;
}

interface ParsedBoardFile {
  board: ArtboardDocumentV1;
}

interface SutuSessionPayload {
  sessionId: string | null;
  accessMode: 'read-write' | 'read-only';
  conflictSessionIds: string[];
  crashedSessionIds: string[];
  hasRecoveryCandidate: boolean;
  activeCommitId?: string | null;
  recoveryCommitId?: string | null;
  heartbeatIntervalMs: number;
  staleTimeoutMs: number;
}

interface SutuBoardRuntimePayload {
  board: ArtboardDocumentV1;
  previews: Record<string, SutuPreviewPayload>;
  managedSnapshots: Record<string, ProjectDataV2>;
  session: SutuSessionPayload | null;
}

interface SutuBoardSaveResultPayload {
  path: string;
  updatedAtMs: number;
  session: SutuSessionPayload | null;
  benchmark?: SutuBoardSaveBenchmarkPayload | null;
}
interface SutuBoardSaveBenchmarkPayload {
  totalMs: number;
  sessionMs: number;
  boardDocumentMs: number;
  deleteRemovedItemsMs: number;
  snapshotWriteMs: number;
  previewWriteMs: number;
  orphanCleanupMs: number;
  dirtyTileCollectMs: number;
  deleteRemovedLayerHeadsMs: number;
  commitRecordMs: number;
  dirtyTileWriteMs: number;
  sessionRefreshMs: number;
  txCommitMs: number;
  fileSizeBytes: number;
  pageCount: number;
  pageSizeBytes: number;
  freelistCount: number;
  liveDbBytes: number;
  freelistBytes: number;
  walSizeBytes: number;
  boardItemCount: number;
  managedSnapshotCount: number;
  previewCount: number;
  dirtyItemCount: number;
  dirtyPreviewItemCount: number;
  dirtyTileItemCount: number;
  dirtyTileLayerCount: number;
  dirtyTileCount: number;
  commitKind: string;
}

export interface SutuCanvasLoadPayloadV2 {
  projectShell: ProjectDataV2;
  rasterLayers: LayerImageLoadPayload[];
}

export function isSutuBoardPath(path: string): boolean {
  return path.toLowerCase().endsWith('.sutu');
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function pathDirname(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  if (index < 0) return '';
  return normalized.slice(0, index);
}

function pathBasename(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index < 0 ? normalized : normalized.slice(index + 1);
}

function pathStem(path: string): string {
  const base = pathBasename(path);
  const dotIndex = base.lastIndexOf('.');
  return dotIndex > 0 ? base.slice(0, dotIndex) : base;
}

function joinPath(basePath: string, relativePath: string): string {
  const normalizedBase = basePath.replace(/[\\/]+$/, '');
  const normalizedRelative = relativePath.replace(/^[\\/]+/, '');
  if (!normalizedBase) return normalizedRelative;
  const separator = normalizedBase.includes('\\') ? '\\' : '/';
  return `${normalizedBase}${separator}${normalizedRelative.replace(/[\\/]+/g, separator)}`;
}

function resolveManagedPath(boardPath: string, persistedPath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(persistedPath) || persistedPath.startsWith('/')) {
    return persistedPath;
  }
  return joinPath(pathDirname(boardPath), persistedPath);
}

function resolvePreviewFilePath(layout: ArtboardDesktopPathLayout, itemId: string): string {
  return joinPath(layout.previewDir, `${itemId}.txt`);
}

function createPreviewPlaceholderEntry(
  item: ArtboardDocumentV1['items'][number]
): ArtboardRuntimePreviewEntry {
  return {
    itemId: item.id,
    dataUrl: resolvePreviewDataUrl({
      fallbackTitle: item.name,
      width: item.documentSize.width,
      height: item.documentSize.height,
    }),
  };
}

async function readPersistedDesktopPreviewDataUrl(
  layout: ArtboardDesktopPathLayout,
  itemId: string
): Promise<string> {
  const previewPath = resolvePreviewFilePath(layout, itemId);
  if (!(await exists(previewPath))) {
    return '';
  }
  return await readTextFile(previewPath).catch(() => '');
}

function isTemporaryDesktopBoardPath(boardPath: string): boolean {
  const lowerPath = boardPath.toLowerCase();
  return lowerPath.includes('artboards') && lowerPath.includes('sessions');
}

function normalizeSutuBoardForWrite(board: ArtboardDocumentV1): ArtboardDocumentV1 {
  return {
    ...board,
    updatedAtMs: Date.now(),
    storageKind: 'desktop-file',
    managedCanvasRoot: undefined,
    previewRoot: undefined,
    items: board.items.map((item) => {
      if (item.source.ownership !== 'managed') {
        return item;
      }
      return {
        ...item,
        source: {
          ...item.source,
          runtime: 'desktop-file',
          path: undefined,
        },
      };
    }),
  };
}

function resolveSutuRuntimePreviews(
  board: ArtboardDocumentV1,
  previews: Record<string, SutuPreviewPayload>
): Record<string, ArtboardRuntimePreviewEntry> {
  return Object.fromEntries(
    board.items.map((item) => {
      const payload = previews[item.id];
      return [
        item.id,
        {
          itemId: item.id,
          dataUrl:
            bytesToDataUrl(payload?.bytes, payload?.mimeType ?? 'application/octet-stream') ??
            createPreviewPlaceholderEntry(item).dataUrl,
        },
      ] as const;
    })
  );
}

function logSutuSaveBenchmark(args: {
  targetPath: string;
  requestBenchmark: ReturnType<typeof buildSutuBoardSaveRequest>['benchmark'];
  resultBenchmark: SutuBoardSaveBenchmarkPayload | null | undefined;
  invokeMs: number;
}): void {
  const previousFileSizeBytes = lastObservedSutuFileSizes.get(args.targetPath) ?? null;
  const fileSizeBytes = args.resultBenchmark?.fileSizeBytes ?? null;
  if (fileSizeBytes !== null) {
    lastObservedSutuFileSizes.set(args.targetPath, fileSizeBytes);
  }
  logArtboardPerf('sutu save roundtrip', {
    target_path: args.targetPath,
    invoke_ms: Math.round(args.invokeMs * 100) / 100,
    request_build_ms: Math.round(args.requestBenchmark.totalMs * 100) / 100,
    request_json_bytes: args.requestBenchmark.requestJsonBytes,
    preview_decode_ms: Math.round(args.requestBenchmark.previewDecodeMs * 100) / 100,
    preview_count: args.requestBenchmark.previewCount,
    decoded_preview_bytes: args.requestBenchmark.decodedPreviewBytes,
    managed_snapshot_count: args.requestBenchmark.managedSnapshotCount,
    managed_layer_bytes: args.requestBenchmark.managedLayerBytes,
    dirty_tile_payload_count: args.requestBenchmark.dirtyTilePayloadCount,
    dirty_tile_payload_bytes: args.requestBenchmark.dirtyTilePayloadBytes,
    rust_total_ms: args.resultBenchmark?.totalMs ?? null,
    rust_snapshot_write_ms: args.resultBenchmark?.snapshotWriteMs ?? null,
    rust_preview_write_ms: args.resultBenchmark?.previewWriteMs ?? null,
    rust_dirty_tile_collect_ms: args.resultBenchmark?.dirtyTileCollectMs ?? null,
    rust_dirty_tile_write_ms: args.resultBenchmark?.dirtyTileWriteMs ?? null,
    rust_tx_commit_ms: args.resultBenchmark?.txCommitMs ?? null,
    dirty_tile_count: args.resultBenchmark?.dirtyTileCount ?? null,
    commit_kind: args.resultBenchmark?.commitKind ?? null,
    file_size_bytes: fileSizeBytes,
    file_size_delta_bytes:
      previousFileSizeBytes === null || fileSizeBytes === null
        ? null
        : fileSizeBytes - previousFileSizeBytes,
    sqlite_page_count: args.resultBenchmark?.pageCount ?? null,
    sqlite_page_size_bytes: args.resultBenchmark?.pageSizeBytes ?? null,
    sqlite_freelist_count: args.resultBenchmark?.freelistCount ?? null,
    sqlite_live_db_bytes: args.resultBenchmark?.liveDbBytes ?? null,
    sqlite_freelist_bytes: args.resultBenchmark?.freelistBytes ?? null,
    sqlite_wal_size_bytes: args.resultBenchmark?.walSizeBytes ?? null,
  });
}

async function saveSutuBoardRuntime(
  state: ArtboardRuntimeBoardState,
  targetPath: string,
  isTempPath: boolean,
  options?: SaveDesktopBoardRuntimeOptions
): Promise<ArtboardRuntimeBoardState> {
  const boardForWrite = normalizeSutuBoardForWrite(state.board);
  const { request, benchmark: requestBenchmark } = buildSutuBoardSaveRequest({
    state: {
      ...state,
      board: boardForWrite,
    },
    targetPath,
    options,
  });
  const invokeStartMs = performance.now();
  const result = await invoke<SutuBoardSaveResultPayload>('save_sutu_board', {
    request: request satisfies SutuBoardSaveRequestPayload,
  });
  logSutuSaveBenchmark({
    targetPath,
    requestBenchmark,
    resultBenchmark: result.benchmark,
    invokeMs: performance.now() - invokeStartMs,
  });

  if (options?.checkpointReason) {
    try {
      await saveSutuCheckpoint(targetPath, options.checkpointReason, options.keepCheckpointCount);
    } catch (error) {
      console.warn('[artboard] failed to save sutu checkpoint', error);
    }
  }

  return {
    board: boardForWrite,
    boardPath: targetPath,
    isBoardTempPath: isTempPath,
    previews: state.previews,
    managedSnapshots: Object.fromEntries(
      Object.entries(state.managedSnapshots).map(([itemId, snapshot]) => [
        itemId,
        cloneProjectSnapshot(snapshot),
      ])
    ),
    sutuSession: result.session,
  };
}

export async function loadManagedSnapshotFromSutuBoard(
  boardPath: string,
  itemId: string
): Promise<ProjectDataV2 | null> {
  return (
    (await invoke<ProjectDataV2 | null>('load_sutu_canvas_snapshot', {
      path: boardPath,
      itemId,
    })) ?? null
  );
}
export async function loadManagedSnapshotTransportFromSutuBoard(
  boardPath: string,
  itemId: string
): Promise<SutuCanvasLoadPayloadV2 | null> {
  return (
    (await invoke<SutuCanvasLoadPayloadV2 | null>('load_sutu_canvas_snapshot_transport', {
      path: boardPath,
      itemId,
    })) ?? null
  );
}

async function loadSutuBoardRuntime(args: {
  boardPath: string;
  includeManagedSnapshots: boolean;
  acquireSession: boolean;
}): Promise<ArtboardRuntimeBoardState> {
  const payload = await invoke<SutuBoardRuntimePayload>('load_sutu_board', {
    path: args.boardPath,
    includeManagedSnapshots: args.includeManagedSnapshots,
    acquireSession: args.acquireSession,
  });
  const board: ArtboardDocumentV1 = {
    ...payload.board,
    storageKind: 'desktop-file',
    managedCanvasRoot: undefined,
    previewRoot: undefined,
  };
  return {
    board,
    boardPath: args.boardPath,
    isBoardTempPath: isTemporaryDesktopBoardPath(args.boardPath),
    previews: resolveSutuRuntimePreviews(board, payload.previews),
    managedSnapshots: Object.fromEntries(
      Object.entries(payload.managedSnapshots).map(([itemId, snapshot]) => [
        itemId,
        cloneProjectSnapshot(snapshot),
      ])
    ),
    sutuSession: payload.session,
  };
}
function resolveDesktopRuntimeBoardShell(
  boardPath: string,
  board: ArtboardDocumentV1
): ArtboardRuntimeBoardState {
  const resolvedItems = board.items.map((item) => {
    if (item.source.ownership !== 'managed' || !item.source.path) {
      return item;
    }
    return {
      ...item,
      source: {
        ...item.source,
        path: resolveManagedPath(boardPath, item.source.path),
      },
    };
  });

  return {
    board: {
      ...board,
      storageKind: 'desktop-file',
      items: resolvedItems,
    },
    boardPath,
    isBoardTempPath: isTemporaryDesktopBoardPath(boardPath),
    previews: Object.fromEntries(
      resolvedItems.map((item) => [item.id, createPreviewPlaceholderEntry(item)])
    ),
    managedSnapshots: {},
    sutuSession: null,
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('[artboard] IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('[artboard] IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('[artboard] IndexedDB transaction aborted'));
  });
}

async function openArtboardDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('[artboard] IndexedDB is unavailable');
  }
  return await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(ARTBOARD_DB_NAME, ARTBOARD_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BOARDS_STORE)) {
        db.createObjectStore(BOARDS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(OBJECTS_STORE)) {
        db.createObjectStore(OBJECTS_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('[artboard] Failed to open artboard DB'));
  });
}

export function loadPersistedArtboardSession(): PersistedArtboardSessionV1 {
  const storage = getStorage();
  if (!storage) {
    return {
      version: 1,
      recentDesktopBoardPath: null,
      recentWebBoardId: null,
      linkedSession: null,
    };
  }
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (!raw) {
      return {
        version: 1,
        recentDesktopBoardPath: null,
        recentWebBoardId: null,
        linkedSession: null,
      };
    }
    const parsed = JSON.parse(raw) as PersistedArtboardSessionV1;
    return {
      version: 1,
      recentDesktopBoardPath:
        typeof parsed.recentDesktopBoardPath === 'string' ? parsed.recentDesktopBoardPath : null,
      recentWebBoardId:
        typeof parsed.recentWebBoardId === 'string' ? parsed.recentWebBoardId : null,
      linkedSession:
        parsed.linkedSession && parsed.linkedSession.version === 1 ? parsed.linkedSession : null,
    };
  } catch {
    return {
      version: 1,
      recentDesktopBoardPath: null,
      recentWebBoardId: null,
      linkedSession: null,
    };
  }
}

export function persistArtboardSession(nextSession: PersistedArtboardSessionV1): void {
  const storage = getStorage();
  if (!storage) return;
  storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(nextSession));
}

export function toPersistedLinkedSession(
  session: ArtboardLinkedSessionState | null
): PersistedArtboardLinkedSessionV1 | null {
  if (!session) return null;
  return {
    version: 1,
    boardId: session.boardId,
    boardPath: session.boardPath,
    itemId: session.itemId,
    viewport: session.viewport,
    selectedItemId: session.selectedItemId,
    storageKind: session.storageKind,
    sourcePath: session.sourcePath,
    sourceWebObjectId: session.sourceWebObjectId,
    sourceFormat: session.sourceFormat,
    isBoardTempPath: session.isBoardTempPath,
  };
}

export function computeDesktopBoardPathLayout(boardPath: string): ArtboardDesktopPathLayout {
  const boardDir = pathDirname(boardPath);
  const boardStem = pathStem(boardPath);
  const containerDir = `${boardStem}.artboard`;
  const managedRootRelative = `${containerDir}/canvases`;
  const previewRootRelative = `${containerDir}/previews`;
  return {
    boardPath,
    boardDir,
    boardStem,
    managedRootRelative,
    previewRootRelative,
    managedCanvasDir: joinPath(boardDir, managedRootRelative),
    previewDir: joinPath(boardDir, previewRootRelative),
  };
}

async function ensureDesktopBoardDirectories(layout: ArtboardDesktopPathLayout): Promise<void> {
  await mkdir(layout.managedCanvasDir, { recursive: true });
  await mkdir(layout.previewDir, { recursive: true });
}

export async function createTemporaryDesktopBoardPath(boardId: string): Promise<string> {
  const configRoot = await appConfigDir();
  const relativeDir = 'artboards/sessions';
  const sessionDir = await join(configRoot, relativeDir);
  await mkdir(sessionDir, { recursive: true });
  return await join(sessionDir, `${boardId}.sutu`);
}

export async function saveDesktopBoardRuntime(
  state: ArtboardRuntimeBoardState,
  targetPath: string,
  isTempPath: boolean,
  options?: SaveDesktopBoardRuntimeOptions
): Promise<ArtboardRuntimeBoardState> {
  if (isSutuBoardPath(targetPath)) {
    return await saveSutuBoardRuntime(state, targetPath, isTempPath, options);
  }
  const layout = computeDesktopBoardPathLayout(targetPath);
  await ensureDesktopBoardDirectories(layout);
  const dirtyItemIds = new Set(options?.dirtyItemIds ?? []);
  const dirtyPreviewItemIds = new Set(options?.dirtyPreviewItemIds ?? []);
  const managedSnapshotWriteMode = options?.managedSnapshotWriteMode ?? 'all';
  const previewWriteMode = options?.previewWriteMode ?? 'all';

  const boardForWrite: ArtboardDocumentV1 = {
    ...state.board,
    updatedAtMs: Date.now(),
    storageKind: 'desktop-file',
    managedCanvasRoot: layout.managedRootRelative,
    previewRoot: layout.previewRootRelative,
    items: state.board.items.map((item) => {
      if (item.source.ownership !== 'managed') {
        return item;
      }
      const persistedPath = joinPath(layout.managedRootRelative, `${item.id}.ora`);
      return {
        ...item,
        source: {
          ...item.source,
          runtime: 'desktop-file',
          path: persistedPath,
          format: 'ora',
        },
      };
    }),
  };

  for (const item of boardForWrite.items) {
    if (item.source.ownership !== 'managed') continue;
    const snapshot = state.managedSnapshots[item.id];
    if (!snapshot) continue;
    const shouldWriteSnapshot =
      managedSnapshotWriteMode === 'all' ||
      (managedSnapshotWriteMode === 'dirty' && dirtyItemIds.has(item.id));
    if (!shouldWriteSnapshot) continue;
    const absoluteCanvasPath = resolveManagedPath(targetPath, item.source.path ?? '');
    await saveProjectSnapshotToTarget({
      targetPath: absoluteCanvasPath,
      targetFormat: 'ora',
      projectData: cloneProjectSnapshot(snapshot),
      updateDocumentPath: false,
      markDocumentClean: false,
    });
  }

  for (const item of boardForWrite.items) {
    const dataUrl = state.previews[item.id]?.dataUrl;
    if (!dataUrl) continue;
    const shouldWritePreview =
      previewWriteMode === 'all' ||
      (previewWriteMode === 'dirty' && dirtyPreviewItemIds.has(item.id));
    if (!shouldWritePreview) continue;
    await writeTextFile(resolvePreviewFilePath(layout, item.id), dataUrl, { create: true });
  }

  await writeTextFile(targetPath, JSON.stringify({ board: boardForWrite }, null, 2), {
    create: true,
  });

  const resolvedItems = boardForWrite.items.map((item) => {
    if (item.source.ownership !== 'managed' || !item.source.path) {
      return item;
    }
    return {
      ...item,
      source: {
        ...item.source,
        path: resolveManagedPath(targetPath, item.source.path),
      },
    };
  });

  return {
    board: { ...boardForWrite, items: resolvedItems },
    boardPath: targetPath,
    isBoardTempPath: isTempPath,
    previews: state.previews,
    managedSnapshots: state.managedSnapshots,
    sutuSession: null,
  };
}

export async function loadDesktopBoardRuntime(
  boardPath: string,
  options?: LoadDesktopBoardRuntimeOptions
): Promise<ArtboardRuntimeBoardState> {
  const finishLoadBoardPerf = startArtboardPerf('open board shell', {
    board_path: boardPath,
    hydrate_managed_snapshots: options?.hydrateManagedSnapshots === true,
  });
  if (isSutuBoardPath(boardPath)) {
    const runtimeBoard = await loadSutuBoardRuntime({
      boardPath,
      includeManagedSnapshots: options?.hydrateManagedSnapshots === true,
      acquireSession: options?.hydrateManagedSnapshots === true,
    });
    finishLoadBoardPerf({
      item_count: runtimeBoard.board.items.length,
      preview_count: Object.keys(runtimeBoard.previews).length,
      managed_snapshot_count: Object.keys(runtimeBoard.managedSnapshots).length,
    });
    return runtimeBoard;
  }
  const raw = await readTextFile(boardPath);
  const parsed = JSON.parse(raw) as ParsedBoardFile;
  const board = parsed.board ?? createEmptyBoard('desktop-file');
  const runtimeBoard = resolveDesktopRuntimeBoardShell(boardPath, board);
  const hydrateManagedSnapshots = options?.hydrateManagedSnapshots === true;
  const previews = await hydrateDesktopBoardPreviews(boardPath, runtimeBoard.board);
  const managedSnapshots: Record<string, ProjectDataV2> = {};

  if (hydrateManagedSnapshots) {
    await Promise.all(
      runtimeBoard.board.items.map(async (item) => {
        if (item.source.ownership !== 'managed' || !item.source.path) {
          return;
        }
        const snapshot = await loadProjectSnapshotFromDesktopPath(item.source.path);
        managedSnapshots[item.id] = cloneProjectSnapshot(snapshot);
        previews[item.id] = {
          itemId: item.id,
          dataUrl:
            previews[item.id]?.dataUrl.trim() ||
            resolvePreviewDataUrl({
              snapshot,
              fallbackTitle: item.name,
              width: item.documentSize.width,
              height: item.documentSize.height,
            }),
        };
      })
    );
  }

  runtimeBoard.previews = previews;
  runtimeBoard.managedSnapshots = managedSnapshots;

  finishLoadBoardPerf({
    item_count: runtimeBoard.board.items.length,
    preview_count: Object.keys(runtimeBoard.previews).length,
    managed_snapshot_count: Object.keys(runtimeBoard.managedSnapshots).length,
  });
  return runtimeBoard;
}

export async function loadDesktopBoardRuntimeShell(
  boardPath: string
): Promise<ArtboardRuntimeBoardState> {
  const finishLoadBoardPerf = startArtboardPerf('open board shell fast-path', {
    board_path: boardPath,
  });
  if (isSutuBoardPath(boardPath)) {
    const runtimeBoard = await loadSutuBoardRuntime({
      boardPath,
      includeManagedSnapshots: false,
      acquireSession: true,
    });
    finishLoadBoardPerf({
      item_count: runtimeBoard.board.items.length,
      preview_count: Object.keys(runtimeBoard.previews).length,
      managed_snapshot_count: Object.keys(runtimeBoard.managedSnapshots).length,
    });
    return runtimeBoard;
  }
  const raw = await readTextFile(boardPath);
  const parsed = JSON.parse(raw) as ParsedBoardFile;
  const board = parsed.board ?? createEmptyBoard('desktop-file');
  const runtimeBoard = resolveDesktopRuntimeBoardShell(boardPath, board);
  finishLoadBoardPerf({
    item_count: runtimeBoard.board.items.length,
    preview_count: Object.keys(runtimeBoard.previews).length,
    managed_snapshot_count: 0,
  });
  return runtimeBoard;
}

export async function hydrateDesktopBoardPreviews(
  boardPath: string,
  board: ArtboardDocumentV1
): Promise<Record<string, ArtboardRuntimePreviewEntry>> {
  if (isSutuBoardPath(boardPath)) {
    return (
      await loadSutuBoardRuntime({
        boardPath,
        includeManagedSnapshots: false,
        acquireSession: false,
      })
    ).previews;
  }
  const layout = computeDesktopBoardPathLayout(boardPath);
  const entries = await Promise.all(
    board.items.map(async (item) => {
      const persistedPreviewDataUrl = await readPersistedDesktopPreviewDataUrl(layout, item.id);
      return [
        item.id,
        {
          itemId: item.id,
          dataUrl: persistedPreviewDataUrl.trim() || createPreviewPlaceholderEntry(item).dataUrl,
        },
      ] as const;
    })
  );
  return Object.fromEntries(entries);
}

export async function saveWebBoardRuntime(
  state: ArtboardRuntimeBoardState
): Promise<ArtboardRuntimeBoardState> {
  const db = await openArtboardDb();
  const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readwrite');
  const boardsStore = transaction.objectStore(BOARDS_STORE);
  const objectsStore = transaction.objectStore(OBJECTS_STORE);
  const updatedBoard: ArtboardDocumentV1 = {
    ...state.board,
    updatedAtMs: Date.now(),
    storageKind: 'web-managed',
  };
  boardsStore.put({
    id: updatedBoard.boardId,
    board: updatedBoard,
    updatedAtMs: updatedBoard.updatedAtMs,
  } satisfies PersistedWebBoardRecord);

  for (const item of updatedBoard.items) {
    if (item.source.ownership !== 'managed' || !item.source.webObjectId) continue;
    const snapshot = state.managedSnapshots[item.id];
    if (!snapshot) continue;
    objectsStore.put({
      id: item.source.webObjectId,
      objectType: 'canvas',
      project: cloneProjectSnapshot(snapshot),
      updatedAtMs: Date.now(),
    } satisfies PersistedWebObjectRecord);
  }

  await transactionDone(transaction);
  db.close();

  return {
    ...state,
    board: updatedBoard,
  };
}

export async function loadWebBoardRuntime(boardId: string): Promise<ArtboardRuntimeBoardState> {
  const db = await openArtboardDb();
  const transaction = db.transaction([BOARDS_STORE, OBJECTS_STORE], 'readonly');
  const boardsStore = transaction.objectStore(BOARDS_STORE);
  const objectsStore = transaction.objectStore(OBJECTS_STORE);
  const boardRecord = await requestToPromise(
    boardsStore.get(boardId) as IDBRequest<PersistedWebBoardRecord | undefined>
  );
  if (!boardRecord?.board) {
    db.close();
    throw new Error('[artboard] Web board not found');
  }

  const managedSnapshots: Record<string, ProjectDataV2> = {};
  const previews: Record<string, ArtboardRuntimePreviewEntry> = {};
  const resolvedItems = await Promise.all(
    boardRecord.board.items.map(async (item) => {
      if (item.source.ownership !== 'managed' || !item.source.webObjectId) {
        return item;
      }
      const objectRecord = await requestToPromise(
        objectsStore.get(item.source.webObjectId) as IDBRequest<
          PersistedWebObjectRecord | undefined
        >
      );
      if (!objectRecord?.project) {
        return item;
      }
      managedSnapshots[item.id] = cloneProjectSnapshot(objectRecord.project);
      previews[item.id] = {
        itemId: item.id,
        dataUrl: resolvePreviewDataUrl({
          snapshot: objectRecord.project,
          fallbackTitle: item.name,
          width: item.documentSize.width,
          height: item.documentSize.height,
        }),
      };
      return item;
    })
  );

  await transactionDone(transaction);
  db.close();

  return {
    board: {
      ...boardRecord.board,
      storageKind: 'web-managed',
      items: resolvedItems,
    },
    boardPath: null,
    isBoardTempPath: false,
    previews,
    managedSnapshots,
    sutuSession: null,
  };
}

export async function deleteWebManagedObject(objectId: string): Promise<void> {
  const db = await openArtboardDb();
  const transaction = db.transaction([OBJECTS_STORE], 'readwrite');
  transaction.objectStore(OBJECTS_STORE).delete(objectId);
  await transactionDone(transaction);
  db.close();
}

export async function persistRecentBoardReference(args: {
  runtime: 'web' | 'tauri';
  boardPath: string | null;
  boardId: string | null;
  linkedSession: ArtboardLinkedSessionState | null;
}): Promise<void> {
  const current = loadPersistedArtboardSession();
  persistArtboardSession({
    version: 1,
    recentDesktopBoardPath:
      args.runtime === 'tauri' ? args.boardPath : current.recentDesktopBoardPath,
    recentWebBoardId: args.runtime === 'web' ? args.boardId : current.recentWebBoardId,
    linkedSession: toPersistedLinkedSession(args.linkedSession),
  });
}

export function getCurrentRuntimeKind(): 'web' | 'tauri' {
  return getRuntimeAdapterKind();
}

export async function touchSutuBoardSession(path: string, sessionId: string): Promise<boolean> {
  return await invoke<boolean>('touch_sutu_session', { path, sessionId });
}

export async function closeSutuBoardSession(path: string, sessionId: string): Promise<boolean> {
  return await invoke<boolean>('close_sutu_session', { path, sessionId });
}
