import { onDocumentRetired } from './desktopWorkspaceState';
// Independent of the save queue: consuming a checkpoint must not consume inspector deltas.
type Tile = { x: number; y: number };
type Delta = { previous: number | null; version: number; tiles: Tile[] };
const changes = new Map<string, Delta[]>();
onDocumentRetired(() => changes.clear());
const limit = 256;
export function noteTileChange(
  id: string,
  previous: number | null,
  version: number,
  tiles: Tile[]
) {
  if (
    tiles.length > limit ||
    tiles.some(
      (t) => !Number.isSafeInteger(t.x) || !Number.isSafeInteger(t.y) || t.x < 0 || t.y < 0
    )
  ) {
    changes.delete(id);
    return;
  }
  const list = changes.get(id) ?? [];
  changes.delete(id);
  if (changes.size >= 128) changes.delete(changes.keys().next().value!);
  if (list.length >= 8) list.shift();
  list.push({ previous, version, tiles: tiles.map(({ x, y }) => ({ x, y })) });
  changes.set(id, list);
}
export function tileChanges(
  id: string,
  previous: number | null | undefined,
  version: number | null
) {
  const full = { kind: 'full' as const };
  if (previous === undefined || version === null) return full;
  if (previous === version) return { kind: 'unchanged' as const };
  let cursor = previous;
  const tiles = new Map<string, Tile>();
  for (const delta of changes.get(id) ?? []) {
    if (delta.previous !== cursor) continue;
    for (const tile of delta.tiles) {
      tiles.set(tile.x + ',' + tile.y, tile);
      if (tiles.size > limit) return full;
    }
    cursor = delta.version;
    if (cursor === version)
      return {
        kind: 'tiles' as const,
        size: 256,
        tiles: [...tiles.values()].map((t) => ({ ...t })),
      };
  }
  return full;
}
