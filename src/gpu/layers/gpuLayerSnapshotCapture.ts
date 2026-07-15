import type { Rect } from '@/utils/strokeBuffer';
import type { GpuLayerStore, TileCoord } from './GpuLayerStore';
import type { GpuStrokeHistoryStore, GpuStrokeHistoryTileSnapshot } from './GpuStrokeHistoryStore';

export interface GpuLayerSnapshotCaptureContext {
  device: GPUDevice;
  transparentLayerTexture: GPUTexture;
  getTilesForRect: (rect: Rect) => TileCoord[];
  layerStore: GpuLayerStore;
}

export function captureLayerHistoryTiles(
  ctx: GpuLayerSnapshotCaptureContext,
  params: {
    entryId: string;
    layerId: string;
    dirtyRect: Rect;
    historyStore: GpuStrokeHistoryStore;
    phase: 'before' | 'after';
    overwrite?: boolean;
    committedEntry?: boolean;
    tiles?: readonly TileCoord[];
  }
): TileCoord[] {
  const tiles = params.tiles ?? ctx.getTilesForRect(params.dirtyRect);
  if (tiles.length === 0) return [];

  const encoder = ctx.device.createCommandEncoder();
  const capturedTiles: TileCoord[] = [];
  for (const coord of tiles) {
    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const texture = ctx.layerStore.getTile(params.layerId, coord)?.texture ?? null;
    if (params.phase === 'before') {
      params.historyStore.captureBeforeTile(
        params.entryId,
        encoder,
        params.layerId,
        coord,
        texture
      );
    } else if (params.committedEntry) {
      params.historyStore.overwriteCommittedAfterTile(
        params.entryId,
        encoder,
        params.layerId,
        coord,
        texture
      );
    } else {
      params.historyStore.captureAfterTile(
        params.entryId,
        encoder,
        params.layerId,
        coord,
        texture,
        {
          overwrite: params.overwrite,
        }
      );
    }
    capturedTiles.push(coord);
  }
  ctx.device.queue.submit([encoder.finish()]);
  return capturedTiles;
}

export function captureLayerTileSnapshot(
  ctx: GpuLayerSnapshotCaptureContext,
  params: {
    layerId: string;
    dirtyRect: Rect;
    historyStore: GpuStrokeHistoryStore;
  }
): GpuStrokeHistoryTileSnapshot | null {
  const tiles = ctx.getTilesForRect(params.dirtyRect);
  if (tiles.length === 0) return null;

  const encoder = ctx.device.createCommandEncoder();
  const snapshot = params.historyStore.captureTileSnapshot({
    encoder,
    layerId: params.layerId,
    dirtyRect: params.dirtyRect,
    tiles: tiles.map((coord) => ({
      coord,
      texture:
        ctx.layerStore.getTile(params.layerId, coord)?.texture ?? ctx.transparentLayerTexture,
    })),
  });
  ctx.device.queue.submit([encoder.finish()]);
  return snapshot;
}
