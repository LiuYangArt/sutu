import type { GpuCanvasRenderer, GpuStrokeHistoryStore, GpuTransformRenderParams } from '@/gpu';
import type { TileCoord } from '@/gpu/layers/GpuLayerStore';
import type { Rect } from '@/utils/strokeBuffer';

const MOVE_DESTINATION_DIRTY_PADDING_PX = 4;

function clampRect(rect: Rect, width: number, height: number): Rect | null {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(width, Math.ceil(rect.right));
  const bottom = Math.min(height, Math.ceil(rect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export function computeGpuMoveSessionDirtyRect(args: {
  sourceBounds: { x: number; y: number; width: number; height: number };
  dx: number;
  dy: number;
  width: number;
  height: number;
}): Rect | null {
  const sourceLeft = args.sourceBounds.x;
  const sourceTop = args.sourceBounds.y;
  const sourceRight = args.sourceBounds.x + args.sourceBounds.width;
  const sourceBottom = args.sourceBounds.y + args.sourceBounds.height;
  const destLeft = sourceLeft + args.dx;
  const destTop = sourceTop + args.dy;
  const destRight = sourceRight + args.dx;
  const destBottom = sourceBottom + args.dy;
  return clampRect(
    {
      left: Math.min(sourceLeft, destLeft) - MOVE_DESTINATION_DIRTY_PADDING_PX,
      top: Math.min(sourceTop, destTop) - MOVE_DESTINATION_DIRTY_PADDING_PX,
      right: Math.max(sourceRight, destRight) + MOVE_DESTINATION_DIRTY_PADDING_PX,
      bottom: Math.max(sourceBottom, destBottom) + MOVE_DESTINATION_DIRTY_PADDING_PX,
    },
    args.width,
    args.height
  );
}

function uniqueTiles(...groups: readonly TileCoord[][]): TileCoord[] {
  const byKey = new Map<string, TileCoord>();
  for (const group of groups) {
    for (const tile of group) {
      byKey.set(`${tile.x},${tile.y}`, tile);
    }
  }
  return Array.from(byKey.values());
}

export function commitGpuMoveInitialPlacement(params: {
  gpuRenderer: GpuCanvasRenderer;
  historyStore: GpuStrokeHistoryStore;
  layerId: string;
  transform: GpuTransformRenderParams;
  entryId: string;
  captureHistory?: boolean;
}): TileCoord[] {
  const dirtyRect = params.transform.dirtyRect;
  if (!dirtyRect) return [];

  const historyBeforeTiles =
    params.captureHistory === false
      ? []
      : params.gpuRenderer.captureLayerHistoryTiles({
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
  return uniqueTiles(historyBeforeTiles, holeTiles);
}

export function anchorGpuMoveInitialPlacement(params: {
  gpuRenderer: GpuCanvasRenderer;
  historyStore: GpuStrokeHistoryStore;
  layerId: string;
  transform: GpuTransformRenderParams;
  entryId: string;
  captureHistory?: boolean;
}): TileCoord[] {
  const dirtyRect = params.transform.dirtyRect;
  const committedTiles = params.gpuRenderer.commitTransform({
    layerId: params.layerId,
    transform: {
      ...params.transform,
      moveSourceSelectionAndHole: false,
      sampleSelectionMaskAtSource: true,
      quality: 'commit',
    },
    historyCapture:
      params.captureHistory === false
        ? undefined
        : {
            entryId: params.entryId,
            store: params.historyStore,
          },
  });
  if (committedTiles.length > 0 && params.captureHistory !== false) {
    const historyAfterTiles = dirtyRect
      ? params.gpuRenderer.captureLayerHistoryTiles({
          entryId: params.entryId,
          layerId: params.layerId,
          dirtyRect,
          historyStore: params.historyStore,
          phase: 'after',
        })
      : [];
    params.historyStore.finalizeStroke(params.entryId);
    return uniqueTiles(committedTiles, historyAfterTiles);
  }
  return committedTiles;
}
