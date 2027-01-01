import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { onDocumentRetired } from '@/stores/desktopWorkspaceState';
import { documentTarget, sameDocument } from './transactions';
import type { Rect } from './patch';

// Record only when the supplied patch covers every possibly nontransparent pixel.
// An unknown layer or a subsequent unindexed edit must never look like an empty layer.
const index = new Map<
  string,
  { version: number; target: ReturnType<typeof documentTarget>; bounds: Rect | null }
>();
onDocumentRetired(() => index.clear());
export function recordNewLayer(id: string, region: Rect, pixels: ImageData) {
  const version = getLayerContentVersion(id);
  if (version === null || pixels.width !== region.width || pixels.height !== region.height) return;
  let x0 = region.width,
    y0 = region.height,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < region.height; y++)
    for (let x = 0; x < region.width; x++) {
      if (!pixels.data[(y * region.width + x) * 4 + 3]) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  if (index.size >= 512) index.delete(index.keys().next().value!);
  index.set(id, {
    target: documentTarget(),
    version,
    bounds:
      x1 < 0
        ? null
        : { x: x0 + region.x, y: y0 + region.y, width: x1 - x0 + 1, height: y1 - y0 + 1 },
  });
}
export function layerExtent(id: string) {
  const entry = index.get(id),
    contentVersion = getLayerContentVersion(id);
  if (!entry || !sameDocument(entry.target) || entry.version !== contentVersion)
    return { contentVersion, contentBounds: null, boundsKnown: false };
  return {
    contentVersion,
    contentBounds: entry.bounds ? { ...entry.bounds } : null,
    boundsKnown: true,
  };
}
