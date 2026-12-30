import { describe, expect, it, vi } from 'vitest';
import type { SparseScratchCompositeSource } from '../types';
import type { TileCoord, TileHandle } from './GpuLayerStore';
import { estimateStrokeHistoryBytesForRenderer } from './gpuStrokeHistoryEstimate';

function createTileGrid(cols: number, rows: number, tileSize = 512) {
  const tiles: TileCoord[] = [];
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      tiles.push({ x, y });
    }
  }
  return {
    tiles,
    getTileRect: (coord: TileCoord) => ({
      originX: coord.x * tileSize,
      originY: coord.y * tileSize,
      width: tileSize,
      height: tileSize,
    }),
  };
}

describe('estimateStrokeHistoryBytesForRenderer', () => {
  it('counts only touched sparse scratch tiles and skips empty transparent before tiles', () => {
    const tileSize = 512;
    const bytesPerTile = tileSize * tileSize * 4; // 1 MB
    const grid = createTileGrid(12, 12, tileSize); // 6000x6000 -> 144 tiles

    // Diagonal sparse stroke touching only 12 tiles out of 144 bounding-box tiles.
    const touchedSet = new Set(
      Array.from({ length: 12 }, (_, i) => `${i * tileSize},${i * tileSize}`)
    );
    const scratchSource: Pick<SparseScratchCompositeSource, 'getTileForDocTile'> = {
      getTileForDocTile: vi.fn((originX: number, originY: number) =>
        touchedSet.has(`${originX},${originY}`)
          ? { texture: {} as GPUTexture, view: {} as GPUTextureView, originX, originY }
          : null
      ),
    };

    const bytes = estimateStrokeHistoryBytesForRenderer({
      layerId: 'layer-empty',
      dirtyRect: { left: 0, top: 0, right: 6000, bottom: 6000 },
      scratchSource,
      renderScale: 1,
      baseLayerCanvas: null,
      bytesPerTileSnapshot: bytesPerTile,
      layerStore: {
        getTileRect: grid.getTileRect,
        getTile: () => null,
        isTileEvictedClean: () => false,
      },
      getTilesForRect: () => grid.tiles,
    });

    // 12 touched tiles * 1 MB (after only; before is null/transparent)
    expect(bytes).toBe(12 * bytesPerTile);
  });

  it('keeps full 6000x6000 stroke on an empty transparent layer within 256 MB (144 MB)', () => {
    const tileSize = 512;
    const bytesPerTile = tileSize * tileSize * 4; // 1 MB
    const grid = createTileGrid(12, 12, tileSize); // 144 tiles
    const scratchSource: Pick<SparseScratchCompositeSource, 'getTileForDocTile'> = {
      getTileForDocTile: (originX, originY) => ({
        texture: {} as GPUTexture,
        view: {} as GPUTextureView,
        originX,
        originY,
      }),
    };

    const bytes = estimateStrokeHistoryBytesForRenderer({
      layerId: 'layer-empty',
      dirtyRect: { left: 0, top: 0, right: 6000, bottom: 6000 },
      scratchSource,
      renderScale: 1,
      baseLayerCanvas: null,
      bytesPerTileSnapshot: bytesPerTile,
      layerStore: {
        getTileRect: grid.getTileRect,
        getTile: () => null,
        isTileEvictedClean: () => false,
      },
      getTilesForRect: () => grid.tiles,
    });

    expect(bytes).toBe(144 * bytesPerTile);
    expect(bytes).toBeLessThanOrEqual(256 * 1024 * 1024);
  });

  it('counts before + after when tiles are resident, evicted-clean, or backed by baseLayerCanvas', () => {
    const tileSize = 512;
    const bytesPerTile = tileSize * tileSize * 4;
    const grid = createTileGrid(2, 2, tileSize); // 4 tiles

    const bytesResidentOrEvicted = estimateStrokeHistoryBytesForRenderer({
      layerId: 'layer-mixed',
      dirtyRect: { left: 0, top: 0, right: 1024, bottom: 1024 },
      scratchSource: null,
      renderScale: 1,
      baseLayerCanvas: null,
      bytesPerTileSnapshot: bytesPerTile,
      layerStore: {
        getTileRect: grid.getTileRect,
        getTile: (_layerId, coord) => (coord.x === 0 && coord.y === 0 ? ({} as TileHandle) : null),
        isTileEvictedClean: (_layerId, coord) => coord.x === 1 && coord.y === 0,
      },
      getTilesForRect: () => grid.tiles,
    });
    // 4 after tiles + 2 before tiles (0,0 resident + 1,0 evicted-clean) = 6 tiles
    expect(bytesResidentOrEvicted).toBe(6 * bytesPerTile);

    const bytesWithBaseCanvas = estimateStrokeHistoryBytesForRenderer({
      layerId: 'layer-filled',
      dirtyRect: { left: 0, top: 0, right: 1024, bottom: 1024 },
      scratchSource: null,
      renderScale: 1,
      baseLayerCanvas: {} as HTMLCanvasElement,
      bytesPerTileSnapshot: bytesPerTile,
      layerStore: {
        getTileRect: grid.getTileRect,
        getTile: () => null,
        isTileEvictedClean: () => false,
      },
      getTilesForRect: () => grid.tiles,
    });
    // All 4 tiles count before + after = 8 tiles
    expect(bytesWithBaseCanvas).toBe(8 * bytesPerTile);
  });
});
