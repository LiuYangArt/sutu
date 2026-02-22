import type { GpuTransformQuality, GpuTransformRenderParams } from '@/gpu';
import type { Rect } from '@/utils/strokeBuffer';
import type { TransformBounds, TransformPoint } from '@/types/transform';
import { createQuadFromBounds, invertHomography, solveHomography } from './transformMath';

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
