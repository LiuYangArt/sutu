import { traceMaskToPaths } from '@/utils/selectionAlgorithms';

export interface SelectionGeometryPoint {
  x: number;
  y: number;
  type?: 'freehand' | 'polygonal';
}

export interface SelectionGeometryBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SelectionGeometryResult {
  hasSelection: boolean;
  selectionMask: ImageData | null;
  selectionPath: SelectionGeometryPoint[][];
  bounds: SelectionGeometryBounds | null;
}

export function pathToMask(
  path: SelectionGeometryPoint[],
  width: number,
  height: number
): ImageData {
  if (path.length === 0) {
    return new ImageData(width, height);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of path) {
    minX = Math.min(minX, pt.x);
    minY = Math.min(minY, pt.y);
    maxX = Math.max(maxX, pt.x);
    maxY = Math.max(maxY, pt.y);
  }

  const originX = Math.max(0, Math.floor(minX) - 1);
  const originY = Math.max(0, Math.floor(minY) - 1);
  const endX = Math.min(width, Math.ceil(maxX) + 2);
  const endY = Math.min(height, Math.ceil(maxY) + 2);
  const localWidth = Math.max(1, endX - originX);
  const localHeight = Math.max(1, endY - originY);

  const canvas = document.createElement('canvas');
  canvas.width = localWidth;
  canvas.height = localHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return new ImageData(width, height);
  }

  ctx.fillStyle = 'white';
  ctx.beginPath();

  const start = path[0];
  if (start) {
    ctx.moveTo(start.x - originX, start.y - originY);
    for (let i = 1; i < path.length; i += 1) {
      const p = path[i];
      if (!p) continue;
      ctx.lineTo(p.x - originX, p.y - originY);
    }
    ctx.closePath();
    ctx.fill();
  }

  const localMask = ctx.getImageData(0, 0, localWidth, localHeight);
  if (originX === 0 && originY === 0 && localWidth === width && localHeight === height) {
    return localMask;
  }

  const fullMask = new ImageData(width, height);
  const fullData = fullMask.data;
  const localData = localMask.data;
  for (let y = 0; y < localHeight; y += 1) {
    const srcStart = y * localWidth * 4;
    const srcEnd = srcStart + localWidth * 4;
    const dstStart = ((y + originY) * width + originX) * 4;
    fullData.set(localData.subarray(srcStart, srcEnd), dstStart);
  }
  return fullMask;
}

export function calculateBounds(paths: SelectionGeometryPoint[][]): SelectionGeometryBounds | null {
  if (paths.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasPoints = false;

  for (const path of paths) {
    for (const pt of path) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
      hasPoints = true;
    }
  }

  if (!hasPoints) return null;

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function isSameSelectionPoint(a: SelectionGeometryPoint, b: SelectionGeometryPoint): boolean {
  return Math.abs(a.x - b.x) < 0.001 && Math.abs(a.y - b.y) < 0.001;
}

function pushUniqueSelectionPoint(
  target: SelectionGeometryPoint[],
  point: SelectionGeometryPoint
): void {
  const last = target[target.length - 1];
  if (last && isSameSelectionPoint(last, point)) {
    return;
  }
  target.push(point);
}

function isPointInsideDocumentEdge(
  point: SelectionGeometryPoint,
  edge: 'left' | 'right' | 'top' | 'bottom',
  docWidth: number,
  docHeight: number
): boolean {
  switch (edge) {
    case 'left':
      return point.x >= 0;
    case 'right':
      return point.x <= docWidth;
    case 'top':
      return point.y >= 0;
    case 'bottom':
      return point.y <= docHeight;
  }
}

function intersectSegmentWithDocumentEdge(
  start: SelectionGeometryPoint,
  end: SelectionGeometryPoint,
  edge: 'left' | 'right' | 'top' | 'bottom',
  docWidth: number,
  docHeight: number
): SelectionGeometryPoint {
  const dx = end.x - start.x;
  const dy = end.y - start.y;

  if (edge === 'left' || edge === 'right') {
    const x = edge === 'left' ? 0 : docWidth;
    const t = Math.abs(dx) < 0.000001 ? 0 : (x - start.x) / dx;
    return {
      x,
      y: start.y + dy * t,
      type: 'polygonal',
    };
  }

  const y = edge === 'top' ? 0 : docHeight;
  const t = Math.abs(dy) < 0.000001 ? 0 : (y - start.y) / dy;
  return {
    x: start.x + dx * t,
    y,
    type: 'polygonal',
  };
}

function clipPathAgainstDocumentEdge(
  path: SelectionGeometryPoint[],
  edge: 'left' | 'right' | 'top' | 'bottom',
  docWidth: number,
  docHeight: number
): SelectionGeometryPoint[] {
  if (path.length === 0) {
    return [];
  }

  const clipped: SelectionGeometryPoint[] = [];
  let previous = path[path.length - 1]!;
  let previousInside = isPointInsideDocumentEdge(previous, edge, docWidth, docHeight);

  for (const current of path) {
    const currentInside = isPointInsideDocumentEdge(current, edge, docWidth, docHeight);

    if (currentInside) {
      if (!previousInside) {
        pushUniqueSelectionPoint(
          clipped,
          intersectSegmentWithDocumentEdge(previous, current, edge, docWidth, docHeight)
        );
      }
      pushUniqueSelectionPoint(clipped, current);
    } else if (previousInside) {
      pushUniqueSelectionPoint(
        clipped,
        intersectSegmentWithDocumentEdge(previous, current, edge, docWidth, docHeight)
      );
    }

    previous = current;
    previousInside = currentInside;
  }

  return clipped;
}

function clipPathToDocument(
  path: SelectionGeometryPoint[],
  docWidth: number,
  docHeight: number
): SelectionGeometryPoint[] {
  if (path.length < 3) {
    return [];
  }

  const first = path[0];
  if (!first) {
    return [];
  }
  const last = path[path.length - 1];
  const wasClosed = !!last && isSameSelectionPoint(first, last);
  let clipped = wasClosed ? path.slice(0, -1) : [...path];

  for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
    clipped = clipPathAgainstDocumentEdge(clipped, edge, docWidth, docHeight);
    if (clipped.length < 3) {
      return [];
    }
  }

  if (wasClosed) {
    pushUniqueSelectionPoint(clipped, {
      ...clipped[0]!,
      type: clipped[0]?.type ?? 'polygonal',
    });
  }

  return clipped;
}

function clipContoursToDocument(
  contours: SelectionGeometryPoint[][],
  docWidth: number,
  docHeight: number
): SelectionGeometryPoint[][] {
  return contours
    .map((path) => clipPathToDocument(path, docWidth, docHeight))
    .filter((path) => path.length >= 3);
}

export function createMaskFromContours(
  contours: SelectionGeometryPoint[][],
  width: number,
  height: number
): ImageData {
  if (contours.length === 0) {
    return new ImageData(width, height);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasPoints = false;

  for (const contour of contours) {
    for (const point of contour) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
      hasPoints = true;
    }
  }

  if (!hasPoints) {
    return new ImageData(width, height);
  }

  const originX = Math.max(0, Math.floor(minX) - 1);
  const originY = Math.max(0, Math.floor(minY) - 1);
  const endX = Math.min(width, Math.ceil(maxX) + 2);
  const endY = Math.min(height, Math.ceil(maxY) + 2);
  const localWidth = Math.max(1, endX - originX);
  const localHeight = Math.max(1, endY - originY);

  const canvas = document.createElement('canvas');
  canvas.width = localWidth;
  canvas.height = localHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return new ImageData(width, height);
  }

  ctx.fillStyle = 'white';
  ctx.beginPath();

  for (const contour of contours) {
    const start = contour[0];
    if (!start) continue;

    ctx.moveTo(start.x - originX, start.y - originY);
    for (let i = 1; i < contour.length; i += 1) {
      const point = contour[i];
      if (!point) continue;
      ctx.lineTo(point.x - originX, point.y - originY);
    }
    ctx.closePath();
  }

  ctx.fill('evenodd');

  const localMask = ctx.getImageData(0, 0, localWidth, localHeight);
  if (originX === 0 && originY === 0 && localWidth === width && localHeight === height) {
    return localMask;
  }

  const fullMask = new ImageData(width, height);
  const fullData = fullMask.data;
  const localData = localMask.data;
  for (let y = 0; y < localHeight; y += 1) {
    const srcStart = y * localWidth * 4;
    const srcEnd = srcStart + localWidth * 4;
    const dstStart = ((y + originY) * width + originX) * 4;
    fullData.set(localData.subarray(srcStart, srcEnd), dstStart);
  }
  return fullMask;
}

export function calculateMaskAlphaBounds(mask: ImageData): SelectionGeometryBounds | null {
  let minX = mask.width;
  let minY = mask.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      const alpha = mask.data[(y * mask.width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < minX || maxY < minY) return null;
  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

export function resolveSelectionGeometryFromMask(
  mask: ImageData,
  tracedPath?: SelectionGeometryPoint[][]
): SelectionGeometryResult {
  const bounds = calculateMaskAlphaBounds(mask);
  const hasSelection = bounds !== null;
  const selectionPath = hasSelection
    ? clipContoursToDocument(tracedPath ?? traceMaskToPaths(mask), mask.width, mask.height)
    : [];

  return {
    hasSelection,
    selectionMask: hasSelection ? mask : null,
    selectionPath,
    bounds,
  };
}

export function resolveSelectionPathGeometryFromContours(
  contours: SelectionGeometryPoint[][],
  width: number,
  height: number
): Pick<SelectionGeometryResult, 'hasSelection' | 'selectionPath' | 'bounds'> {
  const selectionPath = clipContoursToDocument(contours, width, height);
  const bounds = calculateBounds(selectionPath);
  return {
    hasSelection: bounds !== null,
    selectionPath,
    bounds,
  };
}
export function resolveSelectionGeometryFromContours(
  contours: SelectionGeometryPoint[][],
  width: number,
  height: number
): SelectionGeometryResult {
  const pathGeometry = resolveSelectionPathGeometryFromContours(contours, width, height);
  const clippedContours = pathGeometry.selectionPath;
  if (!pathGeometry.hasSelection || clippedContours.length === 0) {
    return {
      hasSelection: false,
      selectionMask: null,
      selectionPath: [],
      bounds: null,
    };
  }

  const mask =
    clippedContours.length === 1
      ? pathToMask(clippedContours[0] ?? [], width, height)
      : createMaskFromContours(clippedContours, width, height);
  const bounds = calculateBounds(clippedContours);

  return {
    hasSelection: !!bounds,
    selectionMask: bounds ? mask : null,
    selectionPath: bounds ? clippedContours : [],
    bounds: bounds ?? null,
  };
}
