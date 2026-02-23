import type {
  TransformBounds,
  TransformMode,
  TransformPoint,
  WarpCornerId,
  WarpHandleSide,
  WarpState,
} from '@/types/transform';
import {
  appendWarpSoftDeformation,
  cloneWarpState,
  createDefaultWarpStateFromQuad,
  evaluateWarpBoundary,
  evaluateWarpResidualContinuous,
  evaluateWarpSurface,
  ensureWarpSoftFieldState,
  getWarpAnchorIndex,
  getWarpAnchorRowCol,
  getWarpCornerAnchorIndex,
  getWarpCornerIdFromAnchorIndex,
  isWarpBoundaryAnchorIndex,
  isWarpCornerAnchorIndex,
  isWarpDefaultForQuad,
  removeWarpSoftDeformation,
  updateWarpSoftDeformationDelta,
  syncWarpCornersFromAnchors,
  updateWarpCornerFromAnchor,
  warpStateToQuad,
  WARP_SOFT_DEFAULT_FALLOFF,
  WARP_SOFT_DEFAULT_MAX_DEFORMATIONS,
  WARP_SOFT_DEFAULT_RADIUS_UV,
  WARP_SOFT_DEFAULT_STRENGTH,
  WARP_GRID_SIZE,
} from './warpSurface';
import {
  buildWarpMesh,
  type WarpMesh,
  type WarpMeshTriangle,
  type WarpMeshVertex,
} from './warpMesh';

export type TransformHandleKind =
  | 'none'
  | 'body'
  | 'outside-rotate'
  | 'warp-soft-body'
  | 'pivot'
  | 'corner-tl'
  | 'corner-tr'
  | 'corner-br'
  | 'corner-bl'
  | 'edge-top'
  | 'edge-right'
  | 'edge-bottom'
  | 'edge-left'
  | `warp-anchor-${number}`
  | `warp-handle-${WarpCornerId}-${WarpHandleSide}`;

export interface TransformGestureModifiers {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export {
  WARP_GRID_SIZE,
  WARP_SOFT_DEFAULT_FALLOFF,
  WARP_SOFT_DEFAULT_MAX_DEFORMATIONS,
  WARP_SOFT_DEFAULT_RADIUS_UV,
  WARP_SOFT_DEFAULT_STRENGTH,
};
export type { WarpMesh, WarpMeshTriangle, WarpMeshVertex };
export { buildWarpMesh };
export {
  appendWarpSoftDeformation,
  cloneWarpState,
  createDefaultWarpStateFromQuad,
  evaluateWarpBoundary,
  evaluateWarpResidualContinuous,
  evaluateWarpSurface,
  ensureWarpSoftFieldState,
  getWarpAnchorIndex,
  getWarpAnchorRowCol,
  getWarpCornerAnchorIndex,
  getWarpCornerIdFromAnchorIndex,
  isWarpBoundaryAnchorIndex,
  isWarpCornerAnchorIndex,
  isWarpDefaultForQuad,
  removeWarpSoftDeformation,
  syncWarpCornersFromAnchors,
  updateWarpSoftDeformationDelta,
  updateWarpCornerFromAnchor,
  warpStateToQuad,
};

export function clonePoint(point: TransformPoint): TransformPoint {
  return { x: point.x, y: point.y };
}

export function clonePoints(points: readonly TransformPoint[]): TransformPoint[] {
  return points.map((point) => clonePoint(point));
}

export function createQuadFromBounds(bounds: TransformBounds): TransformPoint[] {
  const x = bounds.x;
  const y = bounds.y;
  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  return [
    { x, y },
    { x: right, y },
    { x: right, y: bottom },
    { x, y: bottom },
  ];
}

export function computeQuadBounds(quad: readonly TransformPoint[]): TransformBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of quad) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

export function computeQuadCenter(quad: readonly TransformPoint[]): TransformPoint {
  if (quad.length === 0) return { x: 0, y: 0 };
  let sumX = 0;
  let sumY = 0;
  for (const point of quad) {
    sumX += point.x;
    sumY += point.y;
  }
  return {
    x: sumX / quad.length,
    y: sumY / quad.length,
  };
}

export function getTopEdgeAngleRadians(quad: readonly TransformPoint[]): number {
  if (quad.length < 2) return 0;
  const a = quad[0]!;
  const b = quad[1]!;
  return Math.atan2(b.y - a.y, b.x - a.x);
}

export function resolveAspectLocked(linkEnabled: boolean, shiftKey: boolean): boolean {
  return shiftKey ? !linkEnabled : linkEnabled;
}

function isCornerHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'corner-tl' ||
    handle === 'corner-tr' ||
    handle === 'corner-br' ||
    handle === 'corner-bl'
  );
}

function isEdgeHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'edge-top' ||
    handle === 'edge-right' ||
    handle === 'edge-bottom' ||
    handle === 'edge-left'
  );
}

export function resolveAutoGestureMode(
  handle: TransformHandleKind,
  modifiers: TransformGestureModifiers
): TransformMode {
  if (handle === 'outside-rotate') {
    return 'rotate';
  }
  const primaryModifier = modifiers.ctrlKey || modifiers.metaKey;
  if (primaryModifier && modifiers.altKey && modifiers.shiftKey && isCornerHandle(handle)) {
    return 'perspective';
  }
  if (primaryModifier && isEdgeHandle(handle)) {
    return 'skew';
  }
  if (primaryModifier && isCornerHandle(handle)) {
    return 'distort';
  }
  return 'scale';
}

export function resolveGestureMode(args: {
  modeLock: TransformMode;
  handle: TransformHandleKind;
  modifiers: TransformGestureModifiers;
}): TransformMode {
  if (args.modeLock !== 'auto') return args.modeLock;
  return resolveAutoGestureMode(args.handle, args.modifiers);
}

export function rotatePointsAroundPivot(
  points: readonly TransformPoint[],
  pivot: TransformPoint,
  radiansDelta: number
): TransformPoint[] {
  const cos = Math.cos(radiansDelta);
  const sin = Math.sin(radiansDelta);
  return points.map((point) => {
    const localX = point.x - pivot.x;
    const localY = point.y - pivot.y;
    return {
      x: pivot.x + localX * cos - localY * sin,
      y: pivot.y + localX * sin + localY * cos,
    };
  });
}

export function translatePoints(
  points: readonly TransformPoint[],
  deltaX: number,
  deltaY: number
): TransformPoint[] {
  return points.map((point) => ({
    x: point.x + deltaX,
    y: point.y + deltaY,
  }));
}

export function scaleQuadFromBounds(args: {
  quad: readonly TransformPoint[];
  nextBounds: TransformBounds;
  preserveAspect: boolean;
}): TransformPoint[] {
  const current = computeQuadBounds(args.quad);
  const width = Math.max(1e-6, current.width);
  const height = Math.max(1e-6, current.height);

  let nextWidth = Math.max(1e-6, args.nextBounds.width);
  let nextHeight = Math.max(1e-6, args.nextBounds.height);

  if (args.preserveAspect) {
    const aspect = width / height;
    if (Math.abs(nextWidth - current.width) >= Math.abs(nextHeight - current.height)) {
      nextHeight = nextWidth / aspect;
    } else {
      nextWidth = nextHeight * aspect;
    }
  }

  const scaleX = nextWidth / width;
  const scaleY = nextHeight / height;

  return args.quad.map((point) => ({
    x: args.nextBounds.x + (point.x - current.x) * scaleX,
    y: args.nextBounds.y + (point.y - current.y) * scaleY,
  }));
}

/**
 * @deprecated Compatibility helper kept for one migration cycle.
 */
export function buildWarpControlPointsFromQuad(quad: readonly TransformPoint[]): TransformPoint[] {
  return createDefaultWarpStateFromQuad(quad, WARP_GRID_SIZE).anchors;
}

export function createTransformSnapshot(args: {
  quad: readonly TransformPoint[];
  warp: WarpState;
  /**
   * @deprecated Compatibility field kept for one migration cycle.
   */
  warpControlPoints?: readonly TransformPoint[];
  pivot: TransformPoint;
  modeLock: TransformMode;
}) {
  return {
    quad: clonePoints(args.quad),
    warp: cloneWarpState(args.warp),
    warpControlPoints: args.warpControlPoints ? clonePoints(args.warpControlPoints) : undefined,
    pivot: clonePoint(args.pivot),
    modeLock: args.modeLock,
  };
}

function gaussianElimination(matrix: number[][]): number[] | null {
  const n = matrix.length;
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let maxAbs = Math.abs(matrix[col]?.[col] ?? 0);
    for (let row = col + 1; row < n; row += 1) {
      const candidate = Math.abs(matrix[row]?.[col] ?? 0);
      if (candidate > maxAbs) {
        maxAbs = candidate;
        pivot = row;
      }
    }

    if (maxAbs < 1e-8) {
      return null;
    }

    if (pivot !== col) {
      const tmp = matrix[col];
      matrix[col] = matrix[pivot] ?? [];
      matrix[pivot] = tmp ?? [];
    }

    const pivotValue = matrix[col]?.[col] ?? 0;
    if (Math.abs(pivotValue) < 1e-8) {
      return null;
    }

    for (let k = col; k <= n; k += 1) {
      matrix[col]![k] = (matrix[col]?.[k] ?? 0) / pivotValue;
    }

    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = matrix[row]?.[col] ?? 0;
      if (Math.abs(factor) < 1e-12) continue;
      for (let k = col; k <= n; k += 1) {
        matrix[row]![k] = (matrix[row]?.[k] ?? 0) - factor * (matrix[col]?.[k] ?? 0);
      }
    }
  }

  const result: number[] = [];
  for (let row = 0; row < n; row += 1) {
    result.push(matrix[row]?.[n] ?? 0);
  }
  return result;
}

export function solveHomography(
  sourceQuad: readonly TransformPoint[],
  destinationQuad: readonly TransformPoint[]
): number[] | null {
  if (sourceQuad.length < 4 || destinationQuad.length < 4) {
    return null;
  }

  const matrix: number[][] = [];
  for (let i = 0; i < 4; i += 1) {
    const src = sourceQuad[i]!;
    const dst = destinationQuad[i]!;
    const x = src.x;
    const y = src.y;
    const u = dst.x;
    const v = dst.y;

    matrix.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    matrix.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }

  const solution = gaussianElimination(matrix);
  if (!solution || solution.length !== 8) {
    return null;
  }

  return [
    solution[0] ?? 0,
    solution[1] ?? 0,
    solution[2] ?? 0,
    solution[3] ?? 0,
    solution[4] ?? 0,
    solution[5] ?? 0,
    solution[6] ?? 0,
    solution[7] ?? 0,
    1,
  ];
}

export function invertHomography(matrix: readonly number[]): number[] | null {
  if (matrix.length !== 9) return null;
  const a = matrix[0] ?? 0;
  const b = matrix[1] ?? 0;
  const c = matrix[2] ?? 0;
  const d = matrix[3] ?? 0;
  const e = matrix[4] ?? 0;
  const f = matrix[5] ?? 0;
  const g = matrix[6] ?? 0;
  const h = matrix[7] ?? 0;
  const i = matrix[8] ?? 0;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;

  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-8) {
    return null;
  }
  const invDet = 1 / det;
  return [
    A * invDet,
    D * invDet,
    G * invDet,
    B * invDet,
    E * invDet,
    H * invDet,
    C * invDet,
    F * invDet,
    I * invDet,
  ];
}

export function projectPointByHomography(
  matrix: readonly number[],
  point: TransformPoint
): TransformPoint | null {
  if (matrix.length !== 9) return null;
  const x = point.x;
  const y = point.y;
  const w = matrix[6]! * x + matrix[7]! * y + matrix[8]!;
  if (Math.abs(w) < 1e-8) return null;
  return {
    x: (matrix[0]! * x + matrix[1]! * y + matrix[2]!) / w,
    y: (matrix[3]! * x + matrix[4]! * y + matrix[5]!) / w,
  };
}

function toBarycentric(args: {
  point: TransformPoint;
  a: TransformPoint;
  b: TransformPoint;
  c: TransformPoint;
}): { w0: number; w1: number; w2: number } | null {
  const v0x = args.b.x - args.a.x;
  const v0y = args.b.y - args.a.y;
  const v1x = args.c.x - args.a.x;
  const v1y = args.c.y - args.a.y;
  const v2x = args.point.x - args.a.x;
  const v2y = args.point.y - args.a.y;

  const denom = v0x * v1y - v1x * v0y;
  if (Math.abs(denom) <= 1e-8) {
    return null;
  }

  const invDenom = 1 / denom;
  const w1 = (v2x * v1y - v1x * v2y) * invDenom;
  const w2 = (v0x * v2y - v2x * v0y) * invDenom;
  const w0 = 1 - w1 - w2;
  return { w0, w1, w2 };
}

function isInsideTriangle(weights: { w0: number; w1: number; w2: number }): boolean {
  return weights.w0 >= -1e-6 && weights.w1 >= -1e-6 && weights.w2 >= -1e-6;
}

function interpolatePoint(
  weights: { w0: number; w1: number; w2: number },
  points: readonly [TransformPoint, TransformPoint, TransformPoint]
): TransformPoint {
  return {
    x: points[0].x * weights.w0 + points[1].x * weights.w1 + points[2].x * weights.w2,
    y: points[0].y * weights.w0 + points[1].y * weights.w1 + points[2].y * weights.w2,
  };
}

function mapSourcePointToUv(source: TransformPoint, sourceBounds: TransformBounds): TransformPoint {
  const width = Math.max(1e-6, sourceBounds.width);
  const height = Math.max(1e-6, sourceBounds.height);
  return {
    x: Math.max(0, Math.min(1, (source.x - sourceBounds.x) / width)),
    y: Math.max(0, Math.min(1, (source.y - sourceBounds.y) / height)),
  };
}

function cloneSoftDeformation<T extends { centerUv: TransformPoint; deltaCanvas: TransformPoint }>(
  deformation: T
): T {
  return {
    ...deformation,
    centerUv: { x: deformation.centerUv.x, y: deformation.centerUv.y },
    deltaCanvas: { x: deformation.deltaCanvas.x, y: deformation.deltaCanvas.y },
  };
}

export function projectPointToWarpUv(
  point: TransformPoint,
  warp: WarpState,
  sourceBounds: TransformBounds,
  subdivisions = 24
): TransformPoint | null {
  const normalizedSubdivisions = Number.isFinite(subdivisions) ? Math.floor(subdivisions) : 24;
  const safeSubdivisions = Math.max(8, normalizedSubdivisions);
  const mesh = buildWarpMesh({
    warp,
    sourceBounds,
    subdivisionsX: safeSubdivisions,
    subdivisionsY: safeSubdivisions,
  });

  for (const triangle of mesh.triangles) {
    const bary = toBarycentric({
      point,
      a: triangle.destination[0],
      b: triangle.destination[1],
      c: triangle.destination[2],
    });
    if (!bary || !isInsideTriangle(bary)) continue;

    const source = interpolatePoint(bary, triangle.source);
    return mapSourcePointToUv(source, sourceBounds);
  }

  const inverse = solveHomography(warpStateToQuad(warp), createQuadFromBounds(sourceBounds));
  if (!inverse) return null;
  const source = projectPointByHomography(inverse, point);
  if (!source) return null;
  return mapSourcePointToUv(source, sourceBounds);
}

export function mapWarpByHomography(args: {
  warp: WarpState;
  sourceQuad: readonly TransformPoint[];
  destinationQuad: readonly TransformPoint[];
}): WarpState {
  // Keep pure projective transforms on the canonical default warp so auto mode
  // can stay on the GPU projective path instead of degrading into warp mode.
  if (
    args.sourceQuad.length >= 4 &&
    args.destinationQuad.length >= 4 &&
    isWarpDefaultForQuad(args.warp, args.sourceQuad)
  ) {
    return createDefaultWarpStateFromQuad(args.destinationQuad, args.warp.gridSize);
  }

  const matrix = solveHomography(args.sourceQuad, args.destinationQuad);
  if (!matrix) {
    return cloneWarpState(args.warp);
  }

  const nextWarp = cloneWarpState(args.warp);
  nextWarp.anchors = nextWarp.anchors.map(
    (point) => projectPointByHomography(matrix, point) ?? clonePoint(point)
  );

  const cornerIds: WarpCornerId[] = ['tl', 'tr', 'br', 'bl'];
  for (const cornerId of cornerIds) {
    const corner = nextWarp.corners[cornerId];
    corner.anchor = projectPointByHomography(matrix, corner.anchor) ?? clonePoint(corner.anchor);
    corner.handleIn =
      projectPointByHomography(matrix, corner.handleIn) ?? clonePoint(corner.handleIn);
    corner.handleOut =
      projectPointByHomography(matrix, corner.handleOut) ?? clonePoint(corner.handleOut);
  }

  const sourceSoftField = args.warp.softField;
  if (sourceSoftField && sourceSoftField.deformations.length > 0) {
    const nextSoftField = ensureWarpSoftFieldState(nextWarp);
    nextSoftField.defaultRadiusUv = sourceSoftField.defaultRadiusUv;
    nextSoftField.defaultFalloff = sourceSoftField.defaultFalloff;
    nextSoftField.defaultStrength = sourceSoftField.defaultStrength;
    nextSoftField.maxDeformations = sourceSoftField.maxDeformations;
    nextSoftField.deformations = sourceSoftField.deformations.map((deformation) => {
      const center = evaluateWarpSurface(args.warp, deformation.centerUv.x, deformation.centerUv.y);
      const centerPlusDelta = {
        x: center.x + deformation.deltaCanvas.x,
        y: center.y + deformation.deltaCanvas.y,
      };
      const mappedCenter = projectPointByHomography(matrix, center);
      const mappedDeltaTip = projectPointByHomography(matrix, centerPlusDelta);
      if (!mappedCenter || !mappedDeltaTip) {
        return cloneSoftDeformation(deformation);
      }
      const mapped = cloneSoftDeformation(deformation);
      mapped.deltaCanvas = {
        x: mappedDeltaTip.x - mappedCenter.x,
        y: mappedDeltaTip.y - mappedCenter.y,
      };
      return mapped;
    });
  }
  return nextWarp;
}

export function isPointInPolygon(
  point: TransformPoint,
  polygon: readonly TransformPoint[]
): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const pi = polygon[i];
    const pj = polygon[j];
    if (!pi || !pj) continue;
    const yiAbove = pi.y > point.y;
    const yjAbove = pj.y > point.y;
    if (yiAbove === yjAbove) continue;
    const intersectX = ((pj.x - pi.x) * (point.y - pi.y)) / (pj.y - pi.y || 1e-6) + pi.x;
    if (point.x < intersectX) {
      inside = !inside;
    }
  }
  return inside;
}

export function clampBoundsToCanvas(
  bounds: TransformBounds,
  canvasWidth: number,
  canvasHeight: number
): TransformBounds {
  const x = Math.max(0, Math.min(bounds.x, canvasWidth));
  const y = Math.max(0, Math.min(bounds.y, canvasHeight));
  const right = Math.max(x, Math.min(bounds.x + bounds.width, canvasWidth));
  const bottom = Math.max(y, Math.min(bounds.y + bounds.height, canvasHeight));
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}
