import type { LayerImageLoadPayload, ProjectDataV2 } from '@/platform/formats/types';
import {
  isCanvasHydrationActive,
  mountCanvasEntryShell,
  startCanvasHydrationJob,
} from '@/artboard/canvasEntry';
import { mountProjectShellIntoDocument } from '@/artboard/projectBridge';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
} from '@/artboard/types';
import { createId } from '@/artboard/utils';
import { startArtboardPerf } from '@/artboard/perf';
import {
  canReuseResidentCanvasSession,
  establishResidentCanvasSession,
} from '@/artboard/residentCanvasSession';

interface CanvasEntryStoreState {
  appMode: AppMode;
  linkedSession: ArtboardLinkedSessionState | null;
  pendingResizeSync: ArtboardResizeSyncState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationSessionId: string | null;
  canvasHydrationError: string | null;
}

interface CanvasEntryStorePatch extends Partial<CanvasEntryStoreState> {}

export interface ResolvedCanvasProjectData {
  projectData: ProjectDataV2;
  projectFilePath: string | null;
  sourceKind: 'memory' | 'disk';
  cacheState: 'warm' | 'cold';
  cacheSource:
    | 'content-registry'
    | 'workspace-object'
    | 'store-canvas-project'
    | 'store-managed-snapshot'
    | 'desktop-canvas-project'
    | 'desktop-managed-snapshot'
    | 'sutu-transport'
    | 'desktop-file'
    | 'startup-memory';
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}

export function createArtboardLinkedSession(args: {
  boardId: string;
  boardPath: string | null;
  itemId: string;
  viewport: ArtboardLinkedSessionState['viewport'];
  selectedItemId: string | null;
  storageKind: ArtboardLinkedSessionState['storageKind'];
  sourcePath: string | null;
  sourceWebObjectId: string | null;
  sourceFormat: ArtboardLinkedSessionState['sourceFormat'];
  isBoardTempPath: boolean;
}): ArtboardLinkedSessionState {
  return {
    boardId: args.boardId,
    boardPath: args.boardPath,
    itemId: args.itemId,
    viewport: args.viewport,
    selectedItemId: args.selectedItemId,
    storageKind: args.storageKind,
    sourcePath: args.sourcePath,
    sourceWebObjectId: args.sourceWebObjectId,
    sourceFormat: args.sourceFormat,
    isBoardTempPath: args.isBoardTempPath,
  };
}

export function activateLinkedCanvasEntry(args: {
  get: () => CanvasEntryStoreState;
  set: (partial: CanvasEntryStorePatch) => void;
  item: ArtboardItemV1;
  linkedSession: ArtboardLinkedSessionState;
  sourcePath: string | null;
  resolveProjectData: () => Promise<ResolvedCanvasProjectData | null>;
  initialProjectData?: ResolvedCanvasProjectData | null;
  /** Registry version of the content being mounted; the resident session records it. */
  contentVersion: number | null;
  onHydrationSettled?: () => void;
}): string {
  const hydrationSessionId = createId('canvasHydration');
  if (
    canReuseResidentCanvasSession({
      boardId: args.linkedSession.boardId,
      itemId: args.linkedSession.itemId,
      contentVersion: args.contentVersion,
    })
  ) {
    args.set({
      appMode: 'artboard-inline-edit',
      linkedSession: args.linkedSession,
      pendingResizeSync: null,
      canvasEntryState: 'ready',
      canvasHydrationSessionId: null,
      canvasHydrationError: null,
    });
    args.onHydrationSettled?.();
    return hydrationSessionId;
  }
  if (args.initialProjectData) {
    const finishShellPerf = startArtboardPerf('canvas shell mount', {
      item_id: args.item.id,
      project_source: args.initialProjectData.sourceKind,
      cache_state: args.initialProjectData.cacheState,
      cache_source: args.initialProjectData.cacheSource,
      cache_hit: true,
    });
    mountProjectShellIntoDocument(args.initialProjectData.projectData, {
      filePath: args.initialProjectData.projectFilePath,
      fileFormat: args.item.source.format,
      markDirty: false,
      centerOnLoad: false,
    });
    finishShellPerf({ layer_count: args.initialProjectData.projectData.layers.length });
  } else {
    mountCanvasEntryShell(args.item, args.sourcePath, { centerOnLoad: false });
  }
  args.set({
    appMode: 'artboard-inline-edit',
    linkedSession: args.linkedSession,
    pendingResizeSync: null,
    canvasEntryState: args.initialProjectData ? 'hydrating-layers' : 'shell-ready',
    canvasHydrationSessionId: hydrationSessionId,
    canvasHydrationError: null,
  });

  requestAnimationFrame(() => {
    if (!isCanvasHydrationActive(args.get, hydrationSessionId, args.item.id)) {
      return;
    }
    void startCanvasHydrationJob({
      get: args.get,
      set: args.set,
      sessionId: hydrationSessionId,
      item: args.item,
      resolveProjectData: args.resolveProjectData,
      initialProjectData: args.initialProjectData,
      centerOnLoad: false,
      onSettled: () => {
        const state = args.get();
        if (
          args.contentVersion !== null &&
          state.canvasEntryState === 'ready' &&
          state.linkedSession?.itemId === args.item.id &&
          state.linkedSession.boardId === args.linkedSession.boardId
        ) {
          establishResidentCanvasSession({
            boardId: args.linkedSession.boardId,
            itemId: args.item.id,
            documentRevision: hydrationSessionId,
            contentVersion: args.contentVersion,
          });
        }
        args.onHydrationSettled?.();
      },
    });
  });

  return hydrationSessionId;
}
