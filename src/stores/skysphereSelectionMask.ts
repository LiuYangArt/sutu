import type { SelectionMode, SelectionPoint } from './selection';
import { combineMasks, traceMaskToPaths } from '@/utils/selectionAlgorithms';
import {
  projectSkysphereDocToImagePlane,
  type SkyspherePreviewAngles,
} from '@/components/Canvas/canvasUi/skysphereProjection';
import { calculateBounds } from './selectionGeometry';

function isPointInPolygon(path: SelectionPoint[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i, i += 1) {
    const pi = path[i];
    const pj = path[j];
    if (!pi || !pj) continue;
    const yiAbove = pi.y > y;
    const yjAbove = pj.y > y;
    if (yiAbove === yjAbove) continue;
    const intersectX = ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y || 1e-6) + pi.x;
    if (x < intersectX) inside = !inside;
  }
  return inside;
}

export function buildSkysphereSelectionMask(params: {
  path: SelectionPoint[];
  width: number;
  height: number;
  angles: SkyspherePreviewAngles;
}): ImageData {
  const mask = new ImageData(params.width, params.height);
  if (params.path.length < 3) return mask;

  for (let y = 0; y < params.height; y += 1) {
    for (let x = 0; x < params.width; x += 1) {
      const projected = projectSkysphereDocToImagePlane({
        x: x + 0.5,
        y: y + 0.5,
        angles: params.angles,
        documentWidth: params.width,
        documentHeight: params.height,
      });
      if (!projected.visible) continue;
      if (!isPointInPolygon(params.path, projected.x, projected.y)) continue;
      const idx = (y * params.width + x) * 4;
      mask.data[idx] = 255;
      mask.data[idx + 1] = 255;
      mask.data[idx + 2] = 255;
      mask.data[idx + 3] = 255;
    }
  }
  return mask;
}

export function commitSkysphereSelectionMask(params: {
  path: SelectionPoint[];
  width: number;
  height: number;
  angles: SkyspherePreviewAngles;
  mode: SelectionMode;
  hasSelection: boolean;
  baseMask: ImageData | null;
}): {
  mask: ImageData;
  path: SelectionPoint[][];
  bounds: { x: number; y: number; width: number; height: number } | null;
  hasSelection: boolean;
} {
  const nextMask = buildSkysphereSelectionMask(params);
  const mask =
    params.mode === 'new' || !params.hasSelection || !params.baseMask
      ? nextMask
      : combineMasks(params.baseMask, nextMask, params.mode);
  const path = traceMaskToPaths(mask);
  const bounds = calculateBounds(path);
  return {
    mask,
    path,
    bounds,
    hasSelection: path.length > 0 && bounds !== null,
  };
}
