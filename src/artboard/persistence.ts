import { appConfigDir, getRuntimeAdapterKind, invoke, join, mkdir } from '@/platform/adapter';
import type { LayerImageLoadPayload, ProjectDataV2 } from '@/platform/formats/types';
import { cloneProjectSnapshot } from '@/artboard/projectBridge';
import type {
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
import { bytesToDataUrl, resolvePreviewDataUrl } from '@/artboard/utils';
import { saveSutuCheckpoint } from '@/artboard/sutuCheckpoints';
import { idbArtboardWorkspaceRepo } from '@/workspace/repo/artboardWorkspaceRepo';

const SESSION_STORAGE_KEY = 'sutu.artboard.session.v1';
const lastObservedSutuFileSizes = new Map<string, number>();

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

function isTemporaryDesktopBoardPath(boardPath: string): boolean {
  const lowerPath = boardPath.toLowerCase();
  return lowerPath.includes('artboards') && lowerPath.includes('sessions');
}

function assertSutuBoardPath(boardPath: string): void {
  if (isSutuBoardPath(boardPath)) {
    return;
  }
  throw new Error('[artboard] Legacy .sutuboard format is no longer supported');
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

export function loadPersistedArtboardSession(): PersistedArtboardSessionV1 {
  const storage = getStorage();
  if (!storage) {
    return {
      version: 1,
      recentBoardId: null,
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
        recentBoardId: null,
        recentDesktopBoardPath: null,
        recentWebBoardId: null,
        linkedSession: null,
      };
    }
    const parsed = JSON.parse(raw) as PersistedArtboardSessionV1;
    return {
      version: 1,
      recentBoardId:
        typeof parsed.recentBoardId === 'string'
          ? parsed.recentBoardId
          : typeof parsed.recentWebBoardId === 'string'
            ? parsed.recentWebBoardId
            : null,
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
      recentBoardId: null,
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
  assertSutuBoardPath(targetPath);
  return await saveSutuBoardRuntime(state, targetPath, isTempPath, options);
}

export async function loadDesktopBoardRuntime(
  boardPath: string,
  options?: LoadDesktopBoardRuntimeOptions
): Promise<ArtboardRuntimeBoardState> {
  const finishLoadBoardPerf = startArtboardPerf('open board shell', {
    board_path: boardPath,
    hydrate_managed_snapshots: options?.hydrateManagedSnapshots === true,
  });
  assertSutuBoardPath(boardPath);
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

export async function loadDesktopBoardRuntimeShell(
  boardPath: string
): Promise<ArtboardRuntimeBoardState> {
  const finishLoadBoardPerf = startArtboardPerf('open board shell fast-path', {
    board_path: boardPath,
  });
  assertSutuBoardPath(boardPath);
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

export async function hydrateDesktopBoardPreviews(
  boardPath: string,
  board: ArtboardDocumentV1
): Promise<Record<string, ArtboardRuntimePreviewEntry>> {
  void board;
  assertSutuBoardPath(boardPath);
  return (
    await loadSutuBoardRuntime({
      boardPath,
      includeManagedSnapshots: false,
      acquireSession: false,
    })
  ).previews;
}

export async function importDesktopBoardRuntimeToWorkspace(
  boardPath: string
): Promise<ArtboardRuntimeBoardState> {
  assertSutuBoardPath(boardPath);
  const importedRuntimeBoard = await loadSutuBoardRuntime({
    boardPath,
    includeManagedSnapshots: true,
    acquireSession: false,
  });
  const savedRuntimeBoard = await idbArtboardWorkspaceRepo.saveRuntimeBoard({
    ...importedRuntimeBoard,
    boardPath,
    isBoardTempPath: false,
    sutuSession: null,
  });
  return {
    ...savedRuntimeBoard,
    boardPath,
    isBoardTempPath: false,
    sutuSession: null,
  };
}

export interface SaveWebBoardRuntimeOptions {
  managedSnapshotItemIdsToPersist?: readonly string[];
}

export async function saveWebBoardRuntime(
  state: ArtboardRuntimeBoardState,
  options?: SaveWebBoardRuntimeOptions
): Promise<ArtboardRuntimeBoardState> {
  return await idbArtboardWorkspaceRepo.saveRuntimeBoard(state, options);
}

export async function loadWebBoardRuntime(boardId: string): Promise<ArtboardRuntimeBoardState> {
  return await idbArtboardWorkspaceRepo.loadRuntimeBoard(boardId);
}

export async function deleteWebManagedObject(objectId: string): Promise<void> {
  await idbArtboardWorkspaceRepo.deleteManagedObject(objectId);
}

export async function loadWebManagedObjectSnapshot(
  objectId: string
): Promise<ProjectDataV2 | null> {
  return await idbArtboardWorkspaceRepo.loadManagedObjectSnapshot(objectId);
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
    recentBoardId: args.boardId,
    recentDesktopBoardPath:
      args.runtime === 'tauri' ? args.boardPath : current.recentDesktopBoardPath,
    recentWebBoardId: args.boardId,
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
