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

function flattenTriangleAsDegenerateQuad(
  triangle: readonly [TransformPoint, TransformPoint, TransformPoint]
): [number, number, number, number, number, number, number, number] {
  const p0 = triangle[0];
  const p1 = triangle[1];
  const p2 = triangle[2];
  return [p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p2.x, p2.y];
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

const DEFAULT_WARP_PREVIEW_MAX_SUBDIVISIONS = 28;
const WARP_DIRTY_RECT_MARGIN_PX = 2;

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

function invert3x3(
  matrix: readonly [number, number, number, number, number, number, number, number, number]
): readonly [number, number, number, number, number, number, number, number, number] | null {
  const m00 = matrix[0];
  const m01 = matrix[1];
  const m02 = matrix[2];
  const m10 = matrix[3];
  const m11 = matrix[4];
  const m12 = matrix[5];
  const m20 = matrix[6];
  const m21 = matrix[7];
  const m22 = matrix[8];

  const c00 = m11 * m22 - m12 * m21;
  const c01 = -(m10 * m22 - m12 * m20);
  const c02 = m10 * m21 - m11 * m20;
  const c10 = -(m01 * m22 - m02 * m21);
  const c11 = m00 * m22 - m02 * m20;
  const c12 = -(m00 * m21 - m01 * m20);
  const c20 = m01 * m12 - m02 * m11;
  const c21 = -(m00 * m12 - m02 * m10);
  const c22 = m00 * m11 - m01 * m10;

  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (Math.abs(det) <= 1e-8) return null;
  const invDet = 1 / det;

  return [
    c00 * invDet,
    c10 * invDet,
    c20 * invDet,
    c01 * invDet,
    c11 * invDet,
    c21 * invDet,
    c02 * invDet,
    c12 * invDet,
    c22 * invDet,
  ];
}

function solveAffineDestinationToSourceMatrix(args: {
  source: readonly [TransformPoint, TransformPoint, TransformPoint];
  destination: readonly [TransformPoint, TransformPoint, TransformPoint];
}): readonly [number, number, number, number, number, number, number, number, number] | null {
  const d0 = args.destination[0];
  const d1 = args.destination[1];
  const d2 = args.destination[2];
  const s0 = args.source[0];
  const s1 = args.source[1];
  const s2 = args.source[2];

  const destinationMatrix: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ] = [d0.x, d0.y, 1, d1.x, d1.y, 1, d2.x, d2.y, 1];
  const invDestination = invert3x3(destinationMatrix);
  if (!invDestination) return null;

  const solveCoefficients = (
    v0: number,
    v1: number,
    v2: number
  ): readonly [number, number, number] => {
    return [
      invDestination[0] * v0 + invDestination[1] * v1 + invDestination[2] * v2,
      invDestination[3] * v0 + invDestination[4] * v1 + invDestination[5] * v2,
      invDestination[6] * v0 + invDestination[7] * v1 + invDestination[8] * v2,
    ];
  };
  const [a, b, c] = solveCoefficients(s0.x, s1.x, s2.x);
  const [d, e, f] = solveCoefficients(s0.y, s1.y, s2.y);
  return [a, b, c, d, e, f, 0, 0, 1];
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

function computeTriangleBounds(
  triangle: readonly [TransformPoint, TransformPoint, TransformPoint]
): Rect {
  const xs = triangle.map((point) => point.x);
  const ys = triangle.map((point) => point.y);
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

const MOVE_TRANSLATION_DIRTY_PADDING_PX = 4;

export interface BuildTranslationGpuTransformParamsArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement | null;
  baseLayerCanvas?: HTMLCanvasElement;
  sourceTextureOrigin?: readonly [number, number];
  sourceBounds: TransformBounds;
  dx: number;
  dy: number;
  previousDx: number;
  previousDy: number;
  canvasWidth: number;
  canvasHeight: number;
  moveSourceSelectionAndHole?: boolean;
  sampleSelectionMaskAtSource?: boolean;
  sourceBoundsSpace?: 'canvas' | 'source-local';
}

export function buildTranslationGpuTransformParams(
  args: BuildTranslationGpuTransformParamsArgs
): GpuTransformRenderParams | null {
  if (
    args.sourceBounds.width <= 0 ||
    args.sourceBounds.height <= 0 ||
    !Number.isFinite(args.dx) ||
    !Number.isFinite(args.dy) ||
    !Number.isFinite(args.previousDx) ||
    !Number.isFinite(args.previousDy)
  ) {
    return null;
  }

  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const destinationQuad = sourceQuad.map((point) => ({
    x: point.x + args.dx,
    y: point.y + args.dy,
  }));
  const quadTuple = flattenQuad(destinationQuad);
  const sourceRight = args.sourceBounds.x + args.sourceBounds.width;
  const sourceBottom = args.sourceBounds.y + args.sourceBounds.height;
  const left = Math.min(
    args.sourceBounds.x,
    args.sourceBounds.x + args.previousDx,
    args.sourceBounds.x + args.dx
  );
  const top = Math.min(
    args.sourceBounds.y,
    args.sourceBounds.y + args.previousDy,
    args.sourceBounds.y + args.dy
  );
  const right = Math.max(sourceRight, sourceRight + args.previousDx, sourceRight + args.dx);
  const bottom = Math.max(sourceBottom, sourceBottom + args.previousDy, sourceBottom + args.dy);
  const dirtyRect = clampRectToCanvas(
    {
      left: left - MOVE_TRANSLATION_DIRTY_PADDING_PX,
      top: top - MOVE_TRANSLATION_DIRTY_PADDING_PX,
      right: right + MOVE_TRANSLATION_DIRTY_PADDING_PX,
      bottom: bottom + MOVE_TRANSLATION_DIRTY_PADDING_PX,
    },
    args.canvasWidth,
    args.canvasHeight
  );
  if (!dirtyRect) return null;

  return {
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    ...(args.baseLayerCanvas ? { baseLayerCanvas: args.baseLayerCanvas } : {}),
    sourceTextureOrigin: args.sourceTextureOrigin ?? [0, 0],
    useSelectionMask: true,
    sourceEdgePaddingPx: 0,
    clampSourceSamplingToBounds: false,
    moveSourceSelectionAndHole: args.moveSourceSelectionAndHole ?? true,
    sampleSelectionMaskAtSource: args.sampleSelectionMaskAtSource ?? false,
    sourceBoundsSpace: args.sourceBoundsSpace ?? 'canvas',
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
        inverseMatrix: [1, 0, -args.dx, 0, 1, -args.dy, 0, 0, 1],
        destinationQuad: quadTuple,
      },
    ],
    dirtyRect,
    quality: 'preview',
  };
}
export interface BuildProjectiveGpuTransformParamsArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement | null;
  sourceTextureOrigin?: readonly [number, number];
  sourceBounds: TransformBounds;
  quad: readonly TransformPoint[];
  useSelectionMask: boolean;
  sourceEdgePaddingPx?: number;
  clampSourceSamplingToBounds?: boolean;
  quality: GpuTransformQuality;
  canvasWidth: number;
  canvasHeight: number;
}

export interface BuildWarpGpuTransformParamsArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement | null;
  sourceTextureOrigin?: readonly [number, number];
  sourceBounds: TransformBounds;
  warp: WarpState;
  useSelectionMask: boolean;
  sourceEdgePaddingPx?: number;
  clampSourceSamplingToBounds?: boolean;
  quality: GpuTransformQuality;
  canvasWidth: number;
  canvasHeight: number;
  subdivisionsX?: number;
  subdivisionsY?: number;
  previewMaxSubdivisions?: number;
}

interface SourceSamplingConfig {
  sourceEdgePaddingPx: number;
  clampSourceSamplingToBounds: boolean;
}

function resolveSourceSamplingConfig(
  args: {
    sourceEdgePaddingPx?: number;
    clampSourceSamplingToBounds?: boolean;
  },
  defaultPaddingPx: number
): SourceSamplingConfig {
  return {
    sourceEdgePaddingPx: Math.max(0, args.sourceEdgePaddingPx ?? defaultPaddingPx),
    clampSourceSamplingToBounds: args.clampSourceSamplingToBounds ?? true,
  };
}

function resolveWarpPreviewSubdivisions(
  quality: GpuTransformQuality,
  value: number | undefined,
  curvaturePx: number,
  previewMaxSubdivisions?: number
): number {
  if (typeof value === 'number') return clampSubdivisions(value);
  const legacyQuadSubdivisionsBase = quality === 'commit' ? 48 : 32;
  let legacyQuadSubdivisions = legacyQuadSubdivisionsBase;
  if (curvaturePx >= 48) {
    legacyQuadSubdivisions = quality === 'commit' ? 64 : 56;
  } else if (curvaturePx >= 20) {
    legacyQuadSubdivisions = quality === 'commit' ? 56 : 48;
  }

  // Warp now uses triangle cells (2 primitives per grid cell).
  // Scale down subdivision count to keep primitive budget close to the previous quad-cell path.
  const trianglePathSubdivisions = Math.round(legacyQuadSubdivisions / Math.SQRT2);
  if (quality === 'preview') {
    // Keep interactive latency stable for high-curvature handle drags.
    const previewMaxSubdivisionsCap = clampSubdivisions(
      previewMaxSubdivisions ?? DEFAULT_WARP_PREVIEW_MAX_SUBDIVISIONS
    );
    return clampSubdivisions(
      Math.max(8, Math.min(previewMaxSubdivisionsCap, trianglePathSubdivisions))
    );
  }
  return clampSubdivisions(Math.max(8, trianglePathSubdivisions));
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
  const sourceSampling = resolveSourceSamplingConfig(args, 0.5);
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
    sourceTextureOrigin: args.sourceTextureOrigin ?? [0, 0],
    useSelectionMask: args.useSelectionMask,
    ...sourceSampling,
    sourceBounds: {
      left: args.sourceBounds.x,
      top: args.sourceBounds.y,
      right: sourceRight,
      bottom: sourceBottom,
    },
    sourceBoundsSpace: 'canvas',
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
  const sourceSampling = resolveSourceSamplingConfig(args, 0.75);
  const curvaturePx = estimateWarpBoundaryCurvaturePx(args.warp);
  const subdivisionsX = resolveWarpPreviewSubdivisions(
    args.quality,
    args.subdivisionsX,
    curvaturePx,
    args.previewMaxSubdivisions
  );
  const subdivisionsY = resolveWarpPreviewSubdivisions(
    args.quality,
    args.subdivisionsY,
    curvaturePx,
    args.previewMaxSubdivisions
  );
  const mesh = buildWarpMesh({
    verticesOnly: true,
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
      left: Math.min(sourceBoundsRect.left, mesh.bounds.x) - WARP_DIRTY_RECT_MARGIN_PX,
      top: Math.min(sourceBoundsRect.top, mesh.bounds.y) - WARP_DIRTY_RECT_MARGIN_PX,
      right:
        Math.max(sourceBoundsRect.right, mesh.bounds.x + mesh.bounds.width) +
        WARP_DIRTY_RECT_MARGIN_PX,
      bottom:
        Math.max(sourceBoundsRect.bottom, mesh.bounds.y + mesh.bounds.height) +
        WARP_DIRTY_RECT_MARGIN_PX,
    },
    args.canvasWidth,
    args.canvasHeight
  );
  if (!dirtyRect) return null;

  const cells: GpuTransformRenderParams['cells'] = [];
  if (
    args.quality === 'preview' &&
    !args.sourceCanvas &&
    typeof window !== 'undefined' &&
    Reflect.get(window, '__experimentalWarpMesh') === true
  ) {
    const vertices = new Float32Array(mesh.vertices.length * 4);
    mesh.vertices.forEach(({ destination, source }, i) => {
      vertices[4 * i] = destination.x;
      vertices[4 * i + 1] = destination.y;
      vertices[4 * i + 2] = source.x;
      vertices[4 * i + 3] = source.y;
    });
    const { x, y, width, height } = mesh.bounds;
    return {
      layerId: args.layerId,
      sourceId: args.sourceId,
      sourceCanvas: null,
      sourceTextureOrigin: args.sourceTextureOrigin ?? [0, 0],
      useSelectionMask: false,
      ...sourceSampling,
      sourceBounds: sourceBoundsRect,
      sourceBoundsSpace: 'canvas',
      quad: flattenQuad(resolveWarpOuterQuad(args.warp)),
      cells,
      mesh: {
        columns,
        rows,
        vertices,
        bounds: { left: x, top: y, right: x + width, bottom: y + height },
      },
      dirtyRect,
      quality: args.quality,
    };
  }
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      const tl = mesh.vertices[row * verticesPerRow + col];
      const tr = mesh.vertices[row * verticesPerRow + col + 1];
      const bl = mesh.vertices[(row + 1) * verticesPerRow + col];
      const br = mesh.vertices[(row + 1) * verticesPerRow + col + 1];
      if (!tl || !tr || !br || !bl) continue;
      const sourceTriA: [TransformPoint, TransformPoint, TransformPoint] = [
        tl.source,
        tr.source,
        bl.source,
      ];
      const destinationTriA: [TransformPoint, TransformPoint, TransformPoint] = [
        tl.destination,
        tr.destination,
        bl.destination,
      ];
      const inverseTriA = solveAffineDestinationToSourceMatrix({
        source: sourceTriA,
        destination: destinationTriA,
      });
      if (inverseTriA) {
        const triABounds = computeTriangleBounds(destinationTriA);
        if (
          triABounds.right - triABounds.left > 1e-6 &&
          triABounds.bottom - triABounds.top > 1e-6
        ) {
          cells.push({
            row,
            col: col * 2,
            inverseMatrix: inverseTriA,
            destinationQuad: flattenTriangleAsDegenerateQuad(destinationTriA),
          });
        }
      }

      const sourceTriB: [TransformPoint, TransformPoint, TransformPoint] = [
        tr.source,
        br.source,
        bl.source,
      ];
      const destinationTriB: [TransformPoint, TransformPoint, TransformPoint] = [
        tr.destination,
        br.destination,
        bl.destination,
      ];
      const inverseTriB = solveAffineDestinationToSourceMatrix({
        source: sourceTriB,
        destination: destinationTriB,
      });
      if (inverseTriB) {
        const triBBounds = computeTriangleBounds(destinationTriB);
        if (
          triBBounds.right - triBBounds.left > 1e-6 &&
          triBBounds.bottom - triBBounds.top > 1e-6
        ) {
          cells.push({
            row,
            col: col * 2 + 1,
            inverseMatrix: inverseTriB,
            destinationQuad: flattenTriangleAsDegenerateQuad(destinationTriB),
          });
        }
      }
    }
  }
  if (cells.length <= 0) return null;
  return {
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    sourceTextureOrigin: args.sourceTextureOrigin ?? [0, 0],
    useSelectionMask: args.useSelectionMask,
    ...sourceSampling,
    sourceBounds: sourceBoundsRect,
    sourceBoundsSpace: 'canvas',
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
