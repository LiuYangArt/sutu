import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { noteTileChange } from '@/stores/tileChanges';
import type { TileCoord } from './GpuLayerStore';

export function pruneVersions(layers: readonly { id: string }[], ...tables: Map<string, number>[]) {
  const live = new Set(layers.map((l) => l.id));
  for (const table of tables) for (const key of table.keys()) if (!live.has(key)) table.delete(key);
}

// Record exactly the same generation as the texture write. Later CPU sync or
// history writes with no proven footprint break the chain conservatively.
export function recordGpuTiles(
  id: string,
  previous: number | null,
  tiles: readonly TileCoord[],
  size: number
) {
  if (!tiles.length || !Number.isInteger(size) || size < 256 || size % 256 !== 0) return;
  const scale = size / 256;
  if (tiles.length * scale * scale > 256) return;
  const expanded: TileCoord[] = [];
  for (const tile of tiles) {
    if (!Number.isSafeInteger(tile.x) || !Number.isSafeInteger(tile.y)) return;
    for (let y = 0; y < scale; y++)
      for (let x = 0; x < scale; x++)
        expanded.push({ x: tile.x * scale + x, y: tile.y * scale + y });
  }
  const version = getLayerContentVersion(id);
  if (version !== null && version !== previous) noteTileChange(id, previous, version, expanded);
}
