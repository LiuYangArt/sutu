import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchCompositeSource } from '../types';
import { computeTileDrawRegion } from './dirtyTileClip';
import type { GpuLayerStore, TileCoord } from './GpuLayerStore';

export interface EstimateStrokeHistoryBytesParams {
  layerId: string;
  dirtyRect: Rect;
  scratchSource?: Pick<SparseScratchCompositeSource, 'getTileForDocTile'> | null;
  renderScale?: number;
  baseLayerCanvas?: HTMLCanvasElement | null;
  bytesPerTileSnapshot: number;
}

export function estimateStrokeHistoryBytesForRenderer(
  args: EstimateStrokeHistoryBytesParams & {
    layerStore: Pick<GpuLayerStore, 'getTileRect' | 'getTile' | 'isTileEvictedClean'>;
    getTilesForRect: (rect: Rect) => TileCoord[];
  }
): number {
  const {
    layerId,
    dirtyRect,
    scratchSource = null,
    renderScale = 1,
    baseLayerCanvas = null,
    bytesPerTileSnapshot,
    layerStore,
    getTilesForRect,
  } = args;

  if (bytesPerTileSnapshot <= 0) return 0;
  const tiles = getTilesForRect(dirtyRect);
  if (tiles.length === 0) return 0;

  let totalBytes = 0;
  for (const coord of tiles) {
    const rect = layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const drawRegion = computeTileDrawRegion(rect, dirtyRect);
    if (!drawRegion) continue;

    if (scratchSource) {
      const sparseTile = scratchSource.getTileForDocTile(rect.originX, rect.originY, renderScale);
      if (!sparseTile?.view) continue;
    }

    // Every committed tile captures an after snapshot.
    totalBytes += bytesPerTileSnapshot;

    // A before snapshot only consumes GPU memory when the tile already has content
    // (resident on GPU, evicted-clean on CPU, or potentially present in baseLayerCanvas).
    const hasBeforeTile =
      Boolean(layerStore.getTile(layerId, coord)) ||
      layerStore.isTileEvictedClean(layerId, coord) ||
      Boolean(baseLayerCanvas);
    if (hasBeforeTile) {
      totalBytes += bytesPerTileSnapshot;
    }
  }

  return totalBytes;
}
