import type { SelectionPoint } from './selection';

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

export function isPointInSelectionPath(paths: SelectionPoint[][], x: number, y: number): boolean {
  let inside = false;
  for (const contour of paths) {
    if (contour.length < 3) continue;
    if (isPointInPolygon(contour, x, y)) inside = !inside;
  }
  return inside;
}
