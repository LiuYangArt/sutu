import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { createLayerPngReader } from '@/artboard/content/layerPngReuse';
import { startArtboardPerf } from '@/artboard/perf';
import { normalizeSnapshot, toProjectData } from '@/artboard/content/snapshotCodec';
import { buildCurrentProjectSnapshot } from '@/artboard/projectBridge';
import { setResidentCanvasContentVersion } from '@/artboard/residentCanvasSession';
import { applySnapshotToBoard } from '@/artboard/runtimeSnapshot';
import type { ArtboardDocumentV1, ArtboardResizeSyncState } from '@/artboard/types';
import { getCanvasContentChangeCount, getPaintInputActivity } from '@/stores/canvasContentActivity';
import { getCanvasFlattenedImageDisplayCanvas } from '@/stores/fileCanvasExport';

export interface CaptureStoreState {
  currentBoard: ArtboardDocumentV1 | null;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
}

export interface CaptureTarget {
  boardId: string;
  itemId: string;
  /** Registry epoch the canvas was entered in; a load since then discards the capture. */
  epoch: number;
  /** Hydration session of the mounted canvas; scopes layer PNG reuse to one mount. */
  hydrationSessionId: string | null;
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

function readContentActivity(): string {
  const paint = getPaintInputActivity();
  return `${getCanvasContentChangeCount()}:${paint.strokeActive}:${paint.lastPaintInputAtMs}`;
}

/**
 * Read the mounted canvas back from the GPU and commit it to the content registry.
 * Returns the new content version, or null when the board changed meanwhile (the capture
 * is then discarded). Throws when a layer could not be read.
 *
 * `abortIfContentChanged` (idle capture): the user may paint while the layers are read, so
 * a capture during which any layer was written or a stroke started is discarded (null)
 * instead of committing layers read at different moments.
 */
export async function captureCanvasNow(args: {
  get: () => CaptureStoreState;
  set: (partial: Partial<CaptureStoreState>) => void;
  target: CaptureTarget;
  abortIfContentChanged?: boolean;
  /**
   * Idle capture: checked again right before the layers are prepared and read. Preparing
   * finishes strokes and commits floating selections, so it must not start once the user
   * began one.
   */
  canStartReadBack?: () => boolean;
}): Promise<number | null> {
  const { target } = args;
  const activityBefore = readContentActivity();
  const displayCanvas = await getCanvasFlattenedImageDisplayCanvas();
  if (displayCanvas && isTargetCurrent(target, args.get().currentBoard)) {
    args.set({
      displayPreviewCanvases: {
        ...args.get().displayPreviewCanvases,
        [target.itemId]: displayCanvas,
      },
    });
  }
  if (
    args.abortIfContentChanged &&
    (readContentActivity() !== activityBefore || args.canStartReadBack?.() === false)
  ) {
    args.set({ displayPreviewCanvases: omitKey(args.get().displayPreviewCanvases, target.itemId) });
    return null;
  }
  const layerPngReader = createLayerPngReader(target);
  const finishPerf = startArtboardPerf('capture canvas', {
    item_id: target.itemId,
    idle: args.abortIfContentChanged === true,
  });
  const raw = await buildCurrentProjectSnapshot({
    includeThumbnail: true,
    includeFlattenedImage: true,
    includeLayerPngBytes: true,
    flattenedCompositeCanvas: displayCanvas,
    readLayerPng: layerPngReader.read,
  });
  const snapshot = normalizeSnapshot(raw, 'capture');
  finishPerf({
    layers_read: layerPngReader.stats.read,
    layers_reused: layerPngReader.stats.reused,
  });
  if (args.abortIfContentChanged && readContentActivity() !== activityBefore) {
    args.set({ displayPreviewCanvases: omitKey(args.get().displayPreviewCanvases, target.itemId) });
    return null;
  }

  const state = args.get();
  const board = state.currentBoard;
  if (!board || !isTargetCurrent(target, board)) return null;
  const item = board.items.find((candidate) => candidate.id === target.itemId);
  if (!item) return null;

  const version = canvasContentRegistry.commitSnapshot(target.itemId, snapshot);
  layerPngReader.remember(version);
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
  });
  return version;
}
