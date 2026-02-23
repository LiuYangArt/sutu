import type { GpuTransformQuality, GpuTransformRenderParams } from '@/gpu';
import type { Rect } from '@/utils/strokeBuffer';
import type { TransformBounds, TransformPoint, WarpState } from '@/types/transform';
import { createQuadFromBounds, invertHomography, solveHomography } from './transformMath';
import { evaluateWarpBoundary } from './warpSurface';
import { buildWarpMesh } from './warpMesh';

function clampRectToCanvas(rect: Rect, width: number, height: number): Rect | null {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(width, Math.ceil(rect.right));
  const bottom = Math.min(height, Math.ceil(rect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function flattenQuad(
  quad: readonly TransformPoint[]
): [number, number, number, number, number, number, number, number] {
  const p0 = quad[0];
  const p1 = quad[1];
  const p2 = quad[2];
  const p3 = quad[3];
  if (!p0 || !p1 || !p2 || !p3) {
    return [0, 0, 0, 0, 0, 0, 0, 0];
  }
  return [p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y];
}

function toMatrixTuple(
  matrix: readonly number[]
): readonly [number, number, number, number, number, number, number, number, number] {
  return [
    matrix[0] ?? 0,
    matrix[1] ?? 0,
    matrix[2] ?? 0,
    matrix[3] ?? 0,
    matrix[4] ?? 0,
    matrix[5] ?? 0,
    matrix[6] ?? 0,
    matrix[7] ?? 0,
    matrix[8] ?? 0,
  ];
}

function clampSubdivisions(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function distancePointToSegment(
  point: TransformPoint,
  a: TransformPoint,
  b: TransformPoint
): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const apx = point.x - a.x;
  const apy = point.y - a.y;
  const len2 = abx * abx + aby * aby;
  if (len2 <= 1e-6) {
    return Math.hypot(apx, apy);
  }
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / len2));
  const projX = a.x + abx * t;
  const projY = a.y + aby * t;
  return Math.hypot(point.x - projX, point.y - projY);
}

function estimateWarpBoundaryCurvaturePx(warp: WarpState): number {
  const edges: Array<'top' | 'right' | 'bottom' | 'left'> = ['top', 'right', 'bottom', 'left'];
  const samplesPerEdge = 12;
  let maxDeviation = 0;
  for (const edge of edges) {
    const start = evaluateWarpBoundary(warp, edge, 0);
    const end = evaluateWarpBoundary(warp, edge, 1);
    for (let i = 1; i < samplesPerEdge; i += 1) {
      const t = i / samplesPerEdge;
      const point = evaluateWarpBoundary(warp, edge, t);
      maxDeviation = Math.max(maxDeviation, distancePointToSegment(point, start, end));
    }
  }
  return maxDeviation;
}

function computeWarpCellBounds(
  quad: readonly [TransformPoint, TransformPoint, TransformPoint, TransformPoint]
): Rect {
  const xs = quad.map((point) => point.x);
  const ys = quad.map((point) => point.y);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
}

function computeDirtyRectForTransform(
  sourceBounds: TransformBounds,
  quad: readonly TransformPoint[],
  canvasWidth: number,
  canvasHeight: number
): Rect | null {
  const sourceRight = sourceBounds.x + sourceBounds.width;
  const sourceBottom = sourceBounds.y + sourceBounds.height;
  if (quad.length < 4) {
    return clampRectToCanvas(
      {
        left: sourceBounds.x,
        top: sourceBounds.y,
        right: sourceRight,
        bottom: sourceBottom,
      },
      canvasWidth,
      canvasHeight
    );
  }

  const xs = quad.map((point) => point.x);
  const ys = quad.map((point) => point.y);
  return clampRectToCanvas(
    {
      left: Math.min(sourceBounds.x, ...xs),
      top: Math.min(sourceBounds.y, ...ys),
      right: Math.max(sourceRight, ...xs),
      bottom: Math.max(sourceBottom, ...ys),
    },
    canvasWidth,
    canvasHeight
  );
}

export interface BuildProjectiveGpuTransformParamsArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  quad: readonly TransformPoint[];
  useSelectionMask: boolean;
  quality: GpuTransformQuality;
  canvasWidth: number;
  canvasHeight: number;
}

export interface BuildWarpGpuTransformParamsArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  warp: WarpState;
  useSelectionMask: boolean;
  quality: GpuTransformQuality;
  canvasWidth: number;
  canvasHeight: number;
  subdivisionsX?: number;
  subdivisionsY?: number;
}

function resolveWarpPreviewSubdivisions(
  warp: WarpState,
  quality: GpuTransformQuality,
  value: number | undefined
): number {
  if (typeof value === 'number') return clampSubdivisions(value);
  const base = quality === 'commit' ? 48 : 32;
  const curvaturePx = estimateWarpBoundaryCurvaturePx(warp);
  if (curvaturePx >= 48) {
    return quality === 'commit' ? 64 : 56;
  }
  if (curvaturePx >= 20) {
    return quality === 'commit' ? 56 : 48;
  }
  return base;
}

function resolveWarpOuterQuad(warp: WarpState): readonly TransformPoint[] {
  return [
    warp.corners.tl.anchor,
    warp.corners.tr.anchor,
    warp.corners.br.anchor,
    warp.corners.bl.anchor,
  ];
}

export function buildProjectiveGpuTransformParams(
  args: BuildProjectiveGpuTransformParamsArgs
): GpuTransformRenderParams | null {
  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const forward = solveHomography(sourceQuad, args.quad as TransformPoint[]);
  const inverse = forward ? invertHomography(forward) : null;
  if (!inverse) return null;

  const dirtyRect = computeDirtyRectForTransform(
    args.sourceBounds,
    args.quad,
    args.canvasWidth,
    args.canvasHeight
  );
  if (!dirtyRect) return null;

  const quadTuple = flattenQuad(args.quad);
  const sourceRight = args.sourceBounds.x + args.sourceBounds.width;
  const sourceBottom = args.sourceBounds.y + args.sourceBounds.height;

  return {
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    useSelectionMask: args.useSelectionMask,
    sourceBounds: {
      left: args.sourceBounds.x,
      top: args.sourceBounds.y,
      right: sourceRight,
      bottom: sourceBottom,
    },
    quad: quadTuple,
    cells: [
      {
        row: 0,
        col: 0,
        inverseMatrix: toMatrixTuple(inverse),
        destinationQuad: quadTuple,
      },
    ],
    dirtyRect,
    quality: args.quality,
  };
}

export function buildWarpGpuTransformParams(
  args: BuildWarpGpuTransformParamsArgs
): GpuTransformRenderParams | null {
  const subdivisionsX = resolveWarpPreviewSubdivisions(args.warp, args.quality, args.subdivisionsX);
  const subdivisionsY = resolveWarpPreviewSubdivisions(args.warp, args.quality, args.subdivisionsY);
  const mesh = buildWarpMesh({
    warp: args.warp,
    sourceBounds: args.sourceBounds,
    subdivisionsX,
    subdivisionsY,
  });
  const columns = mesh.columns;
  const rows = mesh.rows;
  const verticesPerRow = columns + 1;
  const sourceBoundsRect = {
    left: args.sourceBounds.x,
    top: args.sourceBounds.y,
    right: args.sourceBounds.x + args.sourceBounds.width,
    bottom: args.sourceBounds.y + args.sourceBounds.height,
  };
  const dirtyRect = clampRectToCanvas(
    {
      left: Math.min(sourceBoundsRect.left, mesh.bounds.x),
      top: Math.min(sourceBoundsRect.top, mesh.bounds.y),
      right: Math.max(sourceBoundsRect.right, mesh.bounds.x + mesh.bounds.width),
      bottom: Math.max(sourceBoundsRect.bottom, mesh.bounds.y + mesh.bounds.height),
    },
    args.canvasWidth,
    args.canvasHeight
  );
  if (!dirtyRect) return null;

  const cells: GpuTransformRenderParams['cells'] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      const tl = mesh.vertices[row * verticesPerRow + col];
      const tr = mesh.vertices[row * verticesPerRow + col + 1];
      const bl = mesh.vertices[(row + 1) * verticesPerRow + col];
      const br = mesh.vertices[(row + 1) * verticesPerRow + col + 1];
      if (!tl || !tr || !br || !bl) continue;
      const sourceQuad: [TransformPoint, TransformPoint, TransformPoint, TransformPoint] = [
        tl.source,
        tr.source,
        br.source,
        bl.source,
      ];
      const destinationQuad: [TransformPoint, TransformPoint, TransformPoint, TransformPoint] = [
        tl.destination,
        tr.destination,
        br.destination,
        bl.destination,
      ];
      const forward = solveHomography(sourceQuad, destinationQuad);
      const inverse = forward ? invertHomography(forward) : null;
      if (!inverse) continue;
      const cellBounds = computeWarpCellBounds(destinationQuad);
      if (
        cellBounds.right - cellBounds.left <= 1e-6 ||
        cellBounds.bottom - cellBounds.top <= 1e-6
      ) {
        continue;
      }
      cells.push({
        row,
        col,
        inverseMatrix: toMatrixTuple(inverse),
        destinationQuad: flattenQuad(destinationQuad),
      });
    }
  }
  if (cells.length <= 0) return null;
  return {
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    useSelectionMask: args.useSelectionMask,
    sourceBounds: sourceBoundsRect,
    quad: flattenQuad(resolveWarpOuterQuad(args.warp)),
    cells,
    dirtyRect,
    quality: args.quality,
  };
}

export function createCanvasFromImageData(imageData: ImageData): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.putImageData(imageData, 0, 0);
  }
  return canvas;
}
