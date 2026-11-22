import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot, toProjectData } from '@/artboard/content/snapshotCodec';
import {
  mergePendingDirtyTilePayloads,
  mergePendingDirtyTiles,
} from '@/artboard/persistSettlement';
import {
  buildCurrentProjectDirtyTilePayloadSnapshot,
  buildCurrentProjectSnapshot,
} from '@/artboard/projectBridge';
import { setResidentCanvasContentVersion } from '@/artboard/residentCanvasSession';
import { applySnapshotToBoard } from '@/artboard/runtimeSnapshot';
import type {
  ArtboardDocumentV1,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardResizeSyncState,
} from '@/artboard/types';
import { getCanvasDirtyTileSnapshot } from '@/stores/canvasDirtyTiles';
import { getCanvasFlattenedImageDisplayCanvas } from '@/stores/fileCanvasExport';

export interface CaptureStoreState {
  currentBoard: ArtboardDocumentV1 | null;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
}

export interface CaptureTarget {
  boardId: string;
  itemId: string;
  /** Registry epoch the canvas was entered in; a load since then discards the capture. */
  epoch: number;
  pendingResizeSync: ArtboardResizeSyncState | null;
}

function isTargetCurrent(target: CaptureTarget, board: ArtboardDocumentV1 | null): boolean {
  return (
    canvasContentRegistry.getEpoch() === target.epoch &&
    canvasContentRegistry.getBoardId() === target.boardId &&
    board?.boardId === target.boardId &&
    board.items.some((item) => item.id === target.itemId)
  );
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * Read the mounted canvas back from the GPU and commit it to the content registry.
 * Returns the new content version, or null when the board changed meanwhile (the capture
 * is then discarded). Throws when a layer could not be read.
 */
export async function captureCanvasNow(args: {
  get: () => CaptureStoreState;
  set: (partial: Partial<CaptureStoreState>) => void;
  target: CaptureTarget;
}): Promise<number | null> {
  const { target } = args;
  const displayCanvas = await getCanvasFlattenedImageDisplayCanvas();
  if (displayCanvas && isTargetCurrent(target, args.get().currentBoard)) {
    args.set({
      displayPreviewCanvases: {
        ...args.get().displayPreviewCanvases,
        [target.itemId]: displayCanvas,
      },
    });
  }
  const dirtyTiles = getCanvasDirtyTileSnapshot();
  const dirtyTilePayload =
    Object.keys(dirtyTiles).length > 0
      ? await buildCurrentProjectDirtyTilePayloadSnapshot(dirtyTiles)
      : {};
  const raw = await buildCurrentProjectSnapshot({
    includeThumbnail: true,
    includeFlattenedImage: true,
    includeLayerPngBytes: true,
    flattenedCompositeCanvas: displayCanvas,
  });
  const snapshot = normalizeSnapshot(raw, 'capture');

  const state = args.get();
  const board = state.currentBoard;
  if (!board || !isTargetCurrent(target, board)) return null;
  const item = board.items.find((candidate) => candidate.id === target.itemId);
  if (!item) return null;

  const version = canvasContentRegistry.commitSnapshot(target.itemId, snapshot);
  const { nextBoard, previewUrl } = applySnapshotToBoard({
    board,
    item,
    snapshot: toProjectData(snapshot),
    pendingResizeSync: target.pendingResizeSync,
  });
  canvasContentRegistry.bumpBoardMeta();
  setResidentCanvasContentVersion(target.boardId, target.itemId, version);
  args.set({
    currentBoard: nextBoard,
    previewUrls: { ...state.previewUrls, [target.itemId]: previewUrl },
    displayPreviewCanvases: omitKey(state.displayPreviewCanvases, target.itemId),
    // `.sutu` tile heads until step 4 replaces them; see `mergePendingDirtyTiles`.
    pendingDirtyTilesByItem:
      Object.keys(dirtyTiles).length > 0
        ? {
            ...state.pendingDirtyTilesByItem,
            [target.itemId]: mergePendingDirtyTiles(
              state.pendingDirtyTilesByItem[target.itemId],
              dirtyTiles
            ),
          }
        : state.pendingDirtyTilesByItem,
    pendingDirtyTilePayloadsByItem:
      Object.keys(dirtyTilePayload).length > 0
        ? {
            ...state.pendingDirtyTilePayloadsByItem,
            [target.itemId]: mergePendingDirtyTilePayloads(
              state.pendingDirtyTilePayloadsByItem[target.itemId],
              dirtyTilePayload
            ),
          }
        : state.pendingDirtyTilePayloadsByItem,
  });
  return version;
}
