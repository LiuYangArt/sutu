import type { Rect } from '@/utils/strokeBuffer';
import type { TileCoord } from './GpuLayerStore';

export function getTilesForRect(args: {
  rect: Rect;
  tileSize: number;
  width: number;
  height: number;
}): TileCoord[] {
  const left = Math.max(0, Math.floor(args.rect.left / args.tileSize));
  const top = Math.max(0, Math.floor(args.rect.top / args.tileSize));
  const right = Math.min(
    Math.ceil(args.rect.right / args.tileSize),
    Math.ceil(args.width / args.tileSize)
  );
  const bottom = Math.min(
    Math.ceil(args.rect.bottom / args.tileSize),
    Math.ceil(args.height / args.tileSize)
  );

  const tiles: TileCoord[] = [];
  for (let ty = top; ty < bottom; ty += 1) {
    for (let tx = left; tx < right; tx += 1) {
      tiles.push({ x: tx, y: ty });
    }
  }
  return tiles;
}
