import type { GpuCanvasRenderer } from '@/gpu';
import type { TileCoord } from '@/gpu/layers/GpuLayerStore';
type Binding = { layerId: string; canvas: HTMLCanvasElement; version: number; tiles: Set<string> };
const active = new WeakMap<GpuCanvasRenderer, Binding>();

// Each temporary base canvas belongs to a single immutable transform session.
export function syncTransformBase(
  renderer: GpuCanvasRenderer,
  layerId: string,
  canvas: HTMLCanvasElement,
  tiles: TileCoord[]
) {
  const version = renderer.getTransformLayerVersion?.(layerId);
  let current = active.get(renderer);
  if (
    !current ||
    current.canvas !== canvas ||
    current.layerId !== layerId ||
    current.version !== version
  ) {
    current = { layerId, canvas, version, tiles: new Set() };
    active.set(renderer, current);
  }
  const key = (tile: TileCoord) => tile.x + '_' + tile.y;
  const missing = tiles.filter(
    (tile) => !current.tiles.has(key(tile)) || !renderer.hasTransformTile?.(layerId, tile)
  );
  if (missing.length) {
    renderer.syncLayerTilesFromCanvas(layerId, canvas, missing);
    current.version = renderer.getTransformLayerVersion?.(layerId);
    for (const tile of missing) current.tiles.add(key(tile));
  }
  return missing.length;
}
export function forgetTransformBase(renderer: GpuCanvasRenderer) {
  active.delete(renderer);
}
