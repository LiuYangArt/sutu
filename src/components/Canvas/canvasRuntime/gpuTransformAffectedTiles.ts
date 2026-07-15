export interface GpuTransformTileCoord {
  x: number;
  y: number;
}

function tileKey(tile: GpuTransformTileCoord): string {
  return `${tile.x},${tile.y}`;
}

export function unionGpuTransformAffectedTiles(
  baseSyncedTiles: readonly GpuTransformTileCoord[],
  renderedTiles: readonly GpuTransformTileCoord[]
): GpuTransformTileCoord[] {
  const affectedTiles: GpuTransformTileCoord[] = [];
  const seen = new Set<string>();

  for (const tile of [...baseSyncedTiles, ...renderedTiles]) {
    const key = tileKey(tile);
    if (seen.has(key)) continue;
    seen.add(key);
    affectedTiles.push({ x: tile.x, y: tile.y });
  }

  return affectedTiles;
}
