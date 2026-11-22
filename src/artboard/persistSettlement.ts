import type {
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
} from '@/artboard/types';

/**
 * Pending `.sutu` tiles must accumulate across canvas returns until an explicit save.
 * `.sutu` loads overlay tile heads on the layer PNG, so dropping an earlier return's tiles
 * would leave an older tile head on top of a newer full snapshot.
 */
export function mergePendingDirtyTiles(
  previous: ArtboardManagedDirtyTileSnapshot | undefined,
  next: ArtboardManagedDirtyTileSnapshot
): ArtboardManagedDirtyTileSnapshot {
  const merged: ArtboardManagedDirtyTileSnapshot = { ...(previous ?? {}) };
  for (const [layerId, tiles] of Object.entries(next)) {
    const byKey = new Map((merged[layerId] ?? []).map((tile) => [`${tile.x},${tile.y}`, tile]));
    for (const tile of tiles) byKey.set(`${tile.x},${tile.y}`, tile);
    merged[layerId] = [...byKey.values()];
  }
  return merged;
}

/** Keeps the newest payload per layer tile; see {@link mergePendingDirtyTiles}. */
export function mergePendingDirtyTilePayloads(
  previous: ArtboardManagedDirtyTilePayloadSnapshot | undefined,
  next: ArtboardManagedDirtyTilePayloadSnapshot
): ArtboardManagedDirtyTilePayloadSnapshot {
  const merged: ArtboardManagedDirtyTilePayloadSnapshot = { ...(previous ?? {}) };
  for (const [layerId, payloads] of Object.entries(next)) {
    const byKey = new Map(
      (merged[layerId] ?? []).map((payload) => [`${payload.x},${payload.y}`, payload])
    );
    for (const payload of payloads) byKey.set(`${payload.x},${payload.y}`, payload);
    merged[layerId] = [...byKey.values()];
  }
  return merged;
}
