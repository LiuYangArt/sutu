import type { LayerImageLoadPayload, ProjectDataV2 } from '@/platform/formats/types';
import {
  isCanvasHydrationActive,
  mountCanvasEntryShell,
  startCanvasHydrationJob,
} from '@/artboard/canvasEntry';
import type {
  AppMode,
  ArtboardCanvasEntryState,
  ArtboardItemV1,
  ArtboardLinkedSessionState,
  ArtboardResizeSyncState,
} from '@/artboard/types';
import { createId } from '@/artboard/utils';

interface CanvasEntryStoreState {
  appMode: AppMode;
  managedSnapshots: Record<string, ProjectDataV2>;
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
}): string {
  const hydrationSessionId = createId('canvasHydration');
  mountCanvasEntryShell(args.item, args.sourcePath, { centerOnLoad: false });
  args.set({
    appMode: 'artboard-inline-edit',
    linkedSession: args.linkedSession,
    pendingResizeSync: null,
    canvasEntryState: 'shell-ready',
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
      centerOnLoad: false,
    });
  });

  return hydrationSessionId;
}
