import { create } from 'zustand';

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

export const useCanvasDirtyTileStore = create<CanvasDirtyTileState>((set) => ({
  dirtyTileKeysByLayer: {},
  markLayerTiles: (layerId, tiles) =>
    set((state) => {
      if (tiles.length === 0) {
        return state;
      }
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

export function trackCanvasDirtyTiles(layerId: string, tiles: CanvasDirtyTileCoord[]): void {
  useCanvasDirtyTileStore.getState().markLayerTiles(layerId, tiles);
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
