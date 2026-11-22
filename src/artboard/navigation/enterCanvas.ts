import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot, toProjectData } from '@/artboard/content/snapshotCodec';
import {
  activateLinkedCanvasEntry,
  createArtboardLinkedSession,
  type ResolvedCanvasProjectData,
} from '@/artboard/linkedCanvasSession';
import { markArtboardFlow, startArtboardFlow, startArtboardPerf } from '@/artboard/perf';
import {
  getCurrentRuntimeKind,
  loadWebManagedObjectSnapshot,
  persistRecentBoardReference,
} from '@/artboard/persistence';
import {
  canReuseResidentCanvasSession,
  invalidateResidentCanvasSession,
} from '@/artboard/residentCanvasSession';
import { waitForPendingCapture } from '@/artboard/returnRuntime';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardDocumentV1,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
} from '@/artboard/types';

export interface CanvasNavigationStoreState {
  appMode: AppMode;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  isBoardTempPath: boolean;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
  selectedItemId: string | null;
}

function resolvedFromRegistry(itemId: string): ResolvedCanvasProjectData | null {
  const snapshot = canvasContentRegistry.get(itemId)?.snapshot;
  if (!snapshot) return null;
  return {
    projectData: toProjectData(snapshot),
    projectFilePath: null,
    sourceKind: 'memory',
    cacheState: 'warm',
    cacheSource: 'content-registry',
    benchmarkSessionId: snapshot.benchmark?.sessionId,
  };
}

/**
 * Canvas content for mounting: the registry snapshot, or the workspace copy of an unloaded
 * canvas (which holds exactly the registry version).
 */
async function resolveCanvasSnapshot(
  item: ArtboardItemV1
): Promise<ResolvedCanvasProjectData | null> {
  const fromRegistry = resolvedFromRegistry(item.id);
  if (fromRegistry) return fromRegistry;
  const entry = canvasContentRegistry.get(item.id);
  if (!entry) return null;
  const objectId = item.source.webObjectId;
  if (!objectId) {
    throw new Error(`[artboard] Unloaded canvas ${item.id} has no workspace object id`);
  }
  const stored = await loadWebManagedObjectSnapshot(objectId);
  if (!stored) {
    throw new Error(`[artboard] Workspace object ${objectId} for canvas ${item.id} is missing`);
  }
  const snapshot = normalizeSnapshot(stored, 'stored');
  if (!canvasContentRegistry.restoreUnloadedSnapshot(item.id, entry.version, snapshot)) {
    throw new Error(`[artboard] Canvas ${item.id} changed while its content was loading`);
  }
  return {
    projectData: toProjectData(snapshot),
    projectFilePath: null,
    sourceKind: 'memory',
    cacheState: 'cold',
    cacheSource: 'workspace-object',
  };
}

/** Mount a canvas of the loaded board for inline editing. */
export function activateCanvasFromRegistry(args: {
  get: () => CanvasNavigationStoreState;
  set: (partial: Partial<CanvasNavigationStoreState>) => void;
  item: ArtboardItemV1;
  linkedSession: ArtboardLinkedSessionState;
}): void {
  const entry = canvasContentRegistry.get(args.item.id);
  const contentVersion = entry?.version ?? null;
  if (
    !canReuseResidentCanvasSession({
      boardId: args.linkedSession.boardId,
      itemId: args.item.id,
      contentVersion,
    })
  ) {
    invalidateResidentCanvasSession();
  }
  activateLinkedCanvasEntry({
    get: args.get,
    set: args.set,
    item: args.item,
    linkedSession: args.linkedSession,
    sourcePath: null,
    initialProjectData: resolvedFromRegistry(args.item.id),
    contentVersion,
    resolveProjectData: async () => await resolveCanvasSnapshot(args.item),
  });
}

export async function enterSelectedCanvasAction(args: {
  get: () => CanvasNavigationStoreState;
  set: (partial: Partial<CanvasNavigationStoreState>) => void;
  selectedItem: ArtboardItemV1 | null;
}): Promise<boolean> {
  if (!args.get().currentBoard || !args.selectedItem) return false;
  // A capture still running for the previous canvas owns the GPU document.
  await waitForPendingCapture();
  const board = args.get().currentBoard;
  const item = board?.items.find((candidate) => candidate.id === args.selectedItem?.id) ?? null;
  if (!board || !item || item.source.ownership !== 'managed') return false;

  const enterFlowId = startArtboardFlow('enter-canvas', {
    board_id: board.boardId,
    item_id: item.id,
  });
  args.set({ canvasHydrationError: null });
  const boardPath = args.get().currentBoardPath;
  const linkedSession = createArtboardLinkedSession({
    boardId: board.boardId,
    boardPath,
    itemId: item.id,
    viewport: board.viewport,
    selectedItemId: item.id,
    storageKind: board.storageKind,
    sourcePath: null,
    sourceWebObjectId: item.source.webObjectId ?? null,
    sourceFormat: item.source.format,
    isBoardTempPath: args.get().isBoardTempPath,
  });
  const finishModeSwitchPerf = startArtboardPerf('enter click -> mode switch', {
    item_id: item.id,
  });
  activateCanvasFromRegistry({ get: args.get, set: args.set, item, linkedSession });
  finishModeSwitchPerf({ status: 'success' });
  markArtboardFlow(enterFlowId, 'mode-switched', {
    cache_state: canvasContentRegistry.get(item.id)?.snapshot ? 'warm' : 'cold',
    cache_source: 'content-registry',
  });

  void persistRecentBoardReference({
    runtime: getCurrentRuntimeKind(),
    boardPath,
    boardId: board.boardId,
    linkedSession,
  });
  return true;
}
