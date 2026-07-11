import type {
  GpuCanvasRenderer,
  GpuStrokeHistoryStore,
  GpuStrokeHistoryTileSnapshot,
  GpuTransformRenderParams,
} from '@/gpu';
import type { TileCoord } from '@/gpu/layers/GpuLayerStore';
import type { Rect } from '@/utils/strokeBuffer';
import { isMoveSelectionPerfDiagEnabled } from '../moveSelectionPerfDiag';
import { GPU_TILE_SIZE } from './shared';

interface CommitGpuMoveRepositionParams {
  gpuRenderer: GpuCanvasRenderer;
  historyStore: GpuStrokeHistoryStore;
  layerId: string;
  transform: GpuTransformRenderParams;
  entryId: string;
  previousDestBeforeTiles: GpuStrokeHistoryTileSnapshot;
  width: number;
  height: number;
}

interface CommitGpuMoveRepositionResult {
  committedTiles: TileCoord[];
  destBeforeTiles: GpuStrokeHistoryTileSnapshot;
}

function clampRect(rect: Rect, width: number, height: number): Rect | null {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(width, Math.ceil(rect.right));
  const bottom = Math.min(height, Math.ceil(rect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function unionRect(left: Rect, right: Rect): Rect {
  return {
    left: Math.min(left.left, right.left),
    top: Math.min(left.top, right.top),
    right: Math.max(left.right, right.right),
    bottom: Math.max(left.bottom, right.bottom),
  };
}

function rectFromTiles(snapshot: GpuStrokeHistoryTileSnapshot): Rect | null {
  if (snapshot.dirtyRect) return snapshot.dirtyRect;
  let union: Rect | null = null;
  for (const item of snapshot.tiles) {
    const rect: Rect = {
      left: item.coord.x * GPU_TILE_SIZE,
      top: item.coord.y * GPU_TILE_SIZE,
      right: (item.coord.x + 1) * GPU_TILE_SIZE,
      bottom: (item.coord.y + 1) * GPU_TILE_SIZE,
    };
    union = union ? unionRect(union, rect) : rect;
  }
  return union;
}

function destinationDirtyRect(
  transform: GpuTransformRenderParams,
  width: number,
  height: number
): Rect | null {
  return clampRect(
    {
      left:
        Math.min(transform.quad[0], transform.quad[2], transform.quad[4], transform.quad[6]) - 4,
      top: Math.min(transform.quad[1], transform.quad[3], transform.quad[5], transform.quad[7]) - 4,
      right:
        Math.max(transform.quad[0], transform.quad[2], transform.quad[4], transform.quad[6]) + 4,
      bottom:
        Math.max(transform.quad[1], transform.quad[3], transform.quad[5], transform.quad[7]) + 4,
    },
    width,
    height
  );
}

export function computeGpuMoveRepositionDirtyRect(args: {
  previousDestBeforeTiles: GpuStrokeHistoryTileSnapshot;
  transform: GpuTransformRenderParams;
  width: number;
  height: number;
}): { dirtyRect: Rect; nextDestDirtyRect: Rect } | null {
  const oldDest = rectFromTiles(args.previousDestBeforeTiles);
  const nextDest = destinationDirtyRect(args.transform, args.width, args.height);
  if (!oldDest || !nextDest) return null;
  const paddedOldDest = clampRect(
    {
      left: oldDest.left - 4,
      top: oldDest.top - 4,
      right: oldDest.right + 4,
      bottom: oldDest.bottom + 4,
    },
    args.width,
    args.height
  );
  if (!paddedOldDest) return null;
  const dirtyRect = clampRect(unionRect(paddedOldDest, nextDest), args.width, args.height);
  if (!dirtyRect) return null;
  return { dirtyRect, nextDestDirtyRect: nextDest };
}

export function commitGpuMoveInitialPlacement(params: {
  gpuRenderer: GpuCanvasRenderer;
  historyStore: GpuStrokeHistoryStore;
  layerId: string;
  transform: GpuTransformRenderParams;
  entryId: string;
  width: number;
  height: number;
}): CommitGpuMoveRepositionResult | null {
  const dirtyRect = params.transform.dirtyRect;
  const destDirtyRect = destinationDirtyRect(params.transform, params.width, params.height);
  if (!dirtyRect || !destDirtyRect) return null;

  const historyBeforeTiles = params.gpuRenderer.captureLayerHistoryTiles({
    entryId: params.entryId,
    layerId: params.layerId,
    dirtyRect,
    historyStore: params.historyStore,
    phase: 'before',
  });
  const holeTiles = params.gpuRenderer.commitTransform({
    layerId: params.layerId,
    transform: {
      ...params.transform,
      skipDestinationPaste: true,
      quality: 'commit',
    },
  });
  if (holeTiles.length === 0) {
    if (isMoveSelectionPerfDiagEnabled()) {
      console.warn('[move-diag] initial abort: hole commit produced 0 tiles');
    }
    params.historyStore.discardStroke(params.entryId);
    return null;
  }

  const destBeforeTiles = params.gpuRenderer.captureLayerTileSnapshot({
    layerId: params.layerId,
    dirtyRect: destDirtyRect,
    historyStore: params.historyStore,
  });
  if (!destBeforeTiles) {
    if (isMoveSelectionPerfDiagEnabled()) {
      console.warn('[move-diag] initial abort: dest-before snapshot failed (budget?)');
    }
    params.historyStore.discardStroke(params.entryId);
    return null;
  }

  const pastedTiles = params.gpuRenderer.commitTransform({
    layerId: params.layerId,
    transform: {
      ...params.transform,
      moveSourceSelectionAndHole: false,
      sampleSelectionMaskAtSource: true,
      quality: 'commit',
    },
  });
  if (pastedTiles.length === 0) {
    params.historyStore.destroyTileSnapshot(destBeforeTiles);
    params.historyStore.discardStroke(params.entryId);
    return null;
  }

  const historyAfterTiles = params.gpuRenderer.captureLayerHistoryTiles({
    entryId: params.entryId,
    layerId: params.layerId,
    dirtyRect,
    historyStore: params.historyStore,
    phase: 'after',
  });
  const byKey = new Map<string, TileCoord>();
  for (const tile of [...historyBeforeTiles, ...holeTiles, ...pastedTiles, ...historyAfterTiles]) {
    byKey.set(`${tile.x},${tile.y}`, tile);
  }
  return { committedTiles: Array.from(byKey.values()), destBeforeTiles };
}

export function commitGpuMoveReposition({
  gpuRenderer,
  historyStore,
  layerId,
  transform,
  entryId,
  previousDestBeforeTiles,
  width,
  height,
}: CommitGpuMoveRepositionParams): CommitGpuMoveRepositionResult | null {
  const rects = computeGpuMoveRepositionDirtyRect({
    previousDestBeforeTiles,
    transform,
    width,
    height,
  });
  if (!rects) {
    if (isMoveSelectionPerfDiagEnabled()) {
      console.warn('[move-diag] reposition abort: empty dirty rects');
    }
    historyStore.destroyTileSnapshot(previousDestBeforeTiles);
    return null;
  }

  let destBeforeTiles: GpuStrokeHistoryTileSnapshot | null = null;
  try {
    const historyBeforeTiles = gpuRenderer.captureLayerHistoryTiles({
      entryId,
      layerId,
      dirtyRect: rects.dirtyRect,
      historyStore,
      phase: 'before',
    });
    const restoredTiles = gpuRenderer.applyHistoryTiles({
      layerId,
      tiles: previousDestBeforeTiles.tiles,
    });
    historyStore.destroyTileSnapshot(previousDestBeforeTiles);

    destBeforeTiles = gpuRenderer.captureLayerTileSnapshot({
      layerId,
      dirtyRect: rects.nextDestDirtyRect,
      historyStore,
    });

    const pastedTiles = gpuRenderer.commitTransform({
      layerId,
      transform: {
        ...transform,
        dirtyRect: rects.nextDestDirtyRect,
        moveSourceSelectionAndHole: false,
        sampleSelectionMaskAtSource: true,
        quality: 'commit',
      },
    });
    if (!destBeforeTiles || pastedTiles.length === 0) {
      if (isMoveSelectionPerfDiagEnabled()) {
        console.warn('[move-diag] reposition abort: paste/capture failed', {
          pastedTiles: pastedTiles.length,
          hasDestBefore: Boolean(destBeforeTiles),
        });
      }
      historyStore.destroyTileSnapshot(destBeforeTiles);
      historyStore.discardStroke(entryId);
      return null;
    }

    const historyAfterTiles = gpuRenderer.captureLayerHistoryTiles({
      entryId,
      layerId,
      dirtyRect: rects.dirtyRect,
      historyStore,
      phase: 'after',
    });
    const byKey = new Map<string, TileCoord>();
    for (const tile of [
      ...historyBeforeTiles,
      ...restoredTiles,
      ...pastedTiles,
      ...historyAfterTiles,
    ]) {
      byKey.set(`${tile.x},${tile.y}`, tile);
    }
    return { committedTiles: Array.from(byKey.values()), destBeforeTiles };
  } catch (error) {
    historyStore.destroyTileSnapshot(previousDestBeforeTiles);
    historyStore.destroyTileSnapshot(destBeforeTiles);
    historyStore.discardStroke(entryId);
    throw error;
  }
}
