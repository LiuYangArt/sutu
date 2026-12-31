import type { LayerAction } from './actions';
import { BLEND_MODE_MENU_ITEMS } from '@/utils/blendModeMenu';

// Logical payload budget. No raster allocations or texture reads in this action family.
export const layerBatchLimits = {
  types: ['layer.opacity', 'layer.blendMode'],
  actions: 128,
  references: 1024,
  layers: 256,
  bytes: 65536,
  tiles: 0,
} as const;

export function planLayerBatch(raw: unknown, fraction = false): LayerAction[] {
  const limit = layerBatchLimits;
  if (!Array.isArray(raw) || !raw.length) throw Error('INVALID_BATCH');
  if (raw.length > limit.actions) throw Error('BATCH_LIMIT');
  const layers = new Set<string>();
  let references = 0,
    bytes = 0;
  const plan: LayerAction[] = [];
  for (const action of raw) {
    if (
      !action ||
      typeof action !== 'object' ||
      Object.getPrototypeOf(action) !== Object.prototype ||
      Object.keys(action).sort().join(',') !== 'ids,type,value' ||
      !Array.isArray(action.ids) ||
      !action.ids.length
    )
      throw Error('INVALID_BATCH');
    references += action.ids.length;
    if (references > limit.references) throw Error('BATCH_LIMIT');
    bytes += 64;
    const ids: string[] = [];
    for (const id of action.ids) {
      if (typeof id !== 'string' || !id || id.length > 256) throw Error('INVALID_BATCH');
      bytes += 16 + id.length * 2;
      layers.add(id);
      if (layers.size > limit.layers || bytes > limit.bytes) throw Error('BATCH_LIMIT');
      ids.push(id);
    }
    const { type, value } = action;
    if (type === 'layer.opacity') {
      if (!Number.isFinite(value) || value < 0 || value > (fraction ? 1 : 100))
        throw Error('INVALID_BATCH');
      plan.push({ type, value: fraction ? value * 100 : value, ids });
    } else if (
      type === 'layer.blendMode' &&
      BLEND_MODE_MENU_ITEMS.some((m) => m.kind === 'mode' && m.value === value)
    ) {
      plan.push({ type, value, ids });
    } else throw Error('UNSUPPORTED_BATCH_ACTION');
  }
  return plan;
}

// Bound the compound create + pixels + initial properties operation separately.
// Logical storage only: RGBA8 backing, source, mask, staging and history images.
export const placementLimits = {
  tiles: 128,
  tileSize: 256,
  bytes: 384 * 1024 * 1024,
  pixels: 4194304,
};
export function placementFits(
  p: import('./patch').Placement,
  doc: { width: number; height: number }
) {
  const { x, y, width: w, height: h } = p.region;
  const { width: sw, height: sh } = p.image;
  const { tileSize: size } = placementLimits;
  if (
    ![x, y, w, h, sw, sh, doc.width, doc.height].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    w < 1 ||
    h < 1 ||
    sw < 1 ||
    sh < 1 ||
    x + w > doc.width ||
    y + h > doc.height ||
    w * h > placementLimits.pixels ||
    sw * sh > placementLimits.pixels ||
    p.mask.length !== w * h ||
    p.image.rgba.length !== sw * sh * 4 ||
    !['fit', 'cover', 'reject'].includes(p.policy)
  )
    return false;
  const across = (start: number, len: number) =>
    Math.ceil((start + len) / size) - Math.floor(start / size);
  const bytes = (p.newLayer ? doc.width * doc.height * 4 : 0) + p.image.rgba.length + w * h * 17;
  return bytes <= placementLimits.bytes && across(x, w) * across(y, h) <= placementLimits.tiles;
}
