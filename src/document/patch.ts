import type { WriteTarget } from './transactions';
export type Rect = { x: number; y: number; width: number; height: number };
export type ResultImage = { width: number; height: number; rgba: Uint8Array };
export type Placement = {
  target: WriteTarget;
  // Recheck the grant independently once publication has changed the active layer.
  grantLive?: () => boolean;
  newLayer?: boolean;
  layerOpacity?: number;
  region: Rect;
  mask: Uint8Array;
  image: ResultImage;
  policy: 'reject' | 'fit' | 'cover';
};
type Place = (patch: Placement) => Promise<boolean>;
let handler: Place | undefined;
export function registerPlacement(place: Place) {
  handler = place;
  return () => {
    if (handler === place) handler = undefined;
  };
}
export function placeImage(p: Placement) {
  return handler?.(p) ?? Promise.resolve(false);
}

type RegionReader = (
  id: string,
  region: Rect,
  composite?: boolean,
  checkpoint?: () => void
) => Promise<Uint8Array>;
let reader: RegionReader | undefined;
export function registerRegionReader(next: RegionReader) {
  reader = next;
  return () => {
    if (reader === next) reader = undefined;
  };
}
export async function readRegion(
  id: string,
  region: Rect,
  composite = false,
  checkpoint?: () => void
) {
  const active = reader;
  if (!active) throw Error('NO_RENDERER');
  const bytes = await active(id, region, composite, checkpoint);
  if (active !== reader) throw Error('STALE_SNAPSHOT');
  return bytes;
}

// Replace inside the original R8 mask, interpolating premultiplied colors once.
// Nearest pixel centers. Fit leaves uncovered destination pixels unchanged.
export function stagePlacement(
  before: ImageData,
  { region, mask, image, policy }: Omit<Placement, 'target'>
) {
  const { width: w, height: h } = region;
  const { width: sw, height: sh, rgba } = image;
  if (
    before.width !== w ||
    before.height !== h ||
    w * h !== mask.length ||
    sw * sh * 4 !== rgba.length ||
    sw < 1 ||
    sh < 1
  )
    throw Error('INVALID_DIMENSIONS');
  if (policy === 'reject' && (sw !== w || sh !== h)) throw Error('SIZE_MISMATCH');
  const scale = (policy === 'cover' ? Math.max : Math.min)(w / sw, h / sh);
  const out = new ImageData(new Uint8ClampedArray(before.data), w, h);
  let changed = false;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        m = mask[i]!;
      if (!m) continue;
      const u = Math.floor((x + 0.5 - w / 2) / scale + sw / 2),
        v = Math.floor((y + 0.5 - h / 2) / scale + sh / 2);
      if (u < 0 || u >= sw || v < 0 || v >= sh) continue;
      const s = (v * sw + u) * 4,
        d = i * 4;
      const a = rgba[s + 3]! * m,
        b = before.data[d + 3]! * (255 - m);
      out.data[d + 3] = Math.round((a + b) / 255);
      for (let k = 0; k < 3; k++)
        out.data[d + k] =
          a + b ? Math.round((a * rgba[s + k]! + b * before.data[d + k]!) / (a + b)) : 0;
      for (let k = 0; k < 4; k++) if (out.data[d + k] !== before.data[d + k]) changed = true;
    }
  return changed ? out : null;
}
