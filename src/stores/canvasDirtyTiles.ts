import { create } from 'zustand';
import { noteTileChange } from './tileChanges';
import { getLayerContentVersion, markLayerContentChanged } from '@/stores/canvasContentActivity';

export interface CanvasDirtyTileCoord {
  x: number;
  y: number;
}

interface CanvasDirtyTileState {
  dirtyTileKeysByLayer: Record<string, Record<string, true>>;
  markLayerTiles: (layerId: string, tiles: CanvasDirtyTileCoord[]) => void;
  clearLayer: (layerId: string) => void;
  reset: () => void;
}

export const CANVAS_DIRTY_TILE_SIZE = 256;

function encodeTileKey(x: number, y: number): string {
  return `${x},${y}`;
}

function decodeTileKey(key: string): CanvasDirtyTileCoord | null {
  const [xPart, yPart] = key.split(',');
  if (xPart === undefined || yPart === undefined) {
    return null;
  }
  const x = Number.parseInt(xPart, 10);
  const y = Number.parseInt(yPart, 10);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x, y };
}

function expandDirtyTiles(
  tiles: CanvasDirtyTileCoord[],
  sourceTileSize: number
): CanvasDirtyTileCoord[] {
  if (tiles.length === 0) {
    return tiles;
  }
  if (!Number.isFinite(sourceTileSize) || sourceTileSize <= 0) {
    return tiles;
  }
  if (sourceTileSize === CANVAS_DIRTY_TILE_SIZE) {
    return tiles;
  }

  const expanded: CanvasDirtyTileCoord[] = [];
  for (const tile of tiles) {
    const left = tile.x * sourceTileSize;
    const top = tile.y * sourceTileSize;
    const right = left + sourceTileSize;
    const bottom = top + sourceTileSize;
    const targetLeft = Math.floor(left / CANVAS_DIRTY_TILE_SIZE);
    const targetTop = Math.floor(top / CANVAS_DIRTY_TILE_SIZE);
    const targetRight = Math.ceil(right / CANVAS_DIRTY_TILE_SIZE);
    const targetBottom = Math.ceil(bottom / CANVAS_DIRTY_TILE_SIZE);

    for (let y = targetTop; y < targetBottom; y += 1) {
      for (let x = targetLeft; x < targetRight; x += 1) {
        expanded.push({ x, y });
      }
    }
  }
  return expanded;
}

export const useCanvasDirtyTileStore = create<CanvasDirtyTileState>((set) => ({
  dirtyTileKeysByLayer: {},
  markLayerTiles: (layerId, tiles) =>
    set((state) => {
      if (tiles.length === 0) {
        return state;
      }
      const previous = getLayerContentVersion(layerId);
      markLayerContentChanged(layerId);
      noteTileChange(layerId, previous, getLayerContentVersion(layerId)!, tiles);
      const nextLayerEntries = {
        ...(state.dirtyTileKeysByLayer[layerId] ?? {}),
      };
      for (const tile of tiles) {
        nextLayerEntries[encodeTileKey(tile.x, tile.y)] = true;
      }
      return {
        dirtyTileKeysByLayer: {
          ...state.dirtyTileKeysByLayer,
          [layerId]: nextLayerEntries,
        },
      };
    }),
  clearLayer: (layerId) =>
    set((state) => {
      if (!(layerId in state.dirtyTileKeysByLayer)) {
        return state;
      }
      const next = { ...state.dirtyTileKeysByLayer };
      delete next[layerId];
      return { dirtyTileKeysByLayer: next };
    }),
  reset: () => ({ dirtyTileKeysByLayer: {} }),
}));

export function trackCanvasDirtyTiles(
  layerId: string,
  tiles: CanvasDirtyTileCoord[],
  sourceTileSize = CANVAS_DIRTY_TILE_SIZE
): void {
  useCanvasDirtyTileStore
    .getState()
    .markLayerTiles(layerId, expandDirtyTiles(tiles, sourceTileSize));
}

export function clearCanvasDirtyTilesForLayer(layerId: string): void {
  useCanvasDirtyTileStore.getState().clearLayer(layerId);
}

export function resetCanvasDirtyTiles(): void {
  useCanvasDirtyTileStore.setState({ dirtyTileKeysByLayer: {} });
}

export function getCanvasDirtyTileSnapshot(): Record<string, CanvasDirtyTileCoord[]> {
  const snapshot = useCanvasDirtyTileStore.getState().dirtyTileKeysByLayer;
  return Object.fromEntries(
    Object.entries(snapshot).map(([layerId, tileKeyMap]) => [
      layerId,
      Object.keys(tileKeyMap)
        .map((tileKey) => decodeTileKey(tileKey))
        .filter((tile): tile is CanvasDirtyTileCoord => tile !== null),
    ])
  );
}

export function getCanvasDirtyTileCount(): number {
  return Object.values(useCanvasDirtyTileStore.getState().dirtyTileKeysByLayer).reduce(
    (total, layerTileMap) => total + Object.keys(layerTileMap).length,
    0
  );
}
