import type {
  TransformBounds,
  TransformPoint,
  TransformSelectionProfile,
  WarpState,
} from '@/types/transform';
import { buildWarpMesh } from './warpMesh';

const EPSILON = 1e-6;
const EDGE_AA_SUBPIXEL_OFFSETS: ReadonlyArray<{ x: number; y: number }> = [
  { x: -0.25, y: -0.25 },
  { x: 0.25, y: -0.25 },
  { x: -0.25, y: 0.25 },
  { x: 0.25, y: 0.25 },
];
const EDGE_AA_THRESHOLD = 0.75;

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sampleBilinearAlpha(imageData: ImageData, x: number, y: number): number {
  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return 0;
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;

  const x0 = Math.max(0, Math.min(width - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(y)));
  const x1 = Math.max(0, Math.min(width - 1, x0 + 1));
  const y1 = Math.max(0, Math.min(height - 1, y0 + 1));
  const tx = x - x0;
  const ty = y - y0;
  const idx = (xx: number, yy: number) => (yy * width + xx) * 4 + 3;

  const a00 = imageData.data[idx(x0, y0)] ?? 0;
  const a10 = imageData.data[idx(x1, y0)] ?? 0;
  const a01 = imageData.data[idx(x0, y1)] ?? 0;
  const a11 = imageData.data[idx(x1, y1)] ?? 0;

  const a0 = a00 * (1 - tx) + a10 * tx;
  const a1 = a01 * (1 - tx) + a11 * tx;
  return a0 * (1 - ty) + a1 * ty;
}

function sampleBilinearRgba(
  imageData: ImageData,
  x: number,
  y: number,
  clampBounds?: TransformBounds | null
): [number, number, number, number] {
  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return [0, 0, 0, 0];

  const minX = clampBounds ? clampBounds.x : 0;
  const minY = clampBounds ? clampBounds.y : 0;
  const maxX = clampBounds ? clampBounds.x + clampBounds.width - 1 : width - 1;
  const maxY = clampBounds ? clampBounds.y + clampBounds.height - 1 : height - 1;

  if (!clampBounds && (x < minX || y < minY || x > maxX || y > maxY)) return [0, 0, 0, 0];

  const sampleX = clamp(x, minX, maxX);
  const sampleY = clamp(y, minY, maxY);
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(sampleX)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(sampleY)));
  const x1 = Math.max(0, Math.min(width - 1, x0 + 1));
  const y1 = Math.max(0, Math.min(height - 1, y0 + 1));
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const idx = (xx: number, yy: number) => (yy * width + xx) * 4;

  const i00 = idx(x0, y0);
  const i10 = idx(x1, y0);
  const i01 = idx(x0, y1);
  const i11 = idx(x1, y1);

  const a00 = imageData.data[i00 + 3] ?? 0;
  const a10 = imageData.data[i10 + 3] ?? 0;
  const a01 = imageData.data[i01 + 3] ?? 0;
  const a11 = imageData.data[i11 + 3] ?? 0;
  const alpha0 = a00 * (1 - tx) + a10 * tx;
  const alpha1 = a01 * (1 - tx) + a11 * tx;
  const alpha = alpha0 * (1 - ty) + alpha1 * ty;
  if (alpha <= 0) return [0, 0, 0, 0];

  const samplePremulChannel = (channel: number): number => {
    const c00 = (imageData.data[i00 + channel] ?? 0) * (a00 / 255);
    const c10 = (imageData.data[i10 + channel] ?? 0) * (a10 / 255);
    const c01 = (imageData.data[i01 + channel] ?? 0) * (a01 / 255);
    const c11 = (imageData.data[i11 + channel] ?? 0) * (a11 / 255);
    const c0 = c00 * (1 - tx) + c10 * tx;
    const c1 = c01 * (1 - tx) + c11 * tx;
    return c0 * (1 - ty) + c1 * ty;
  };

  const alphaNorm = alpha / 255;
  if (alphaNorm <= 1e-8) return [0, 0, 0, 0];
  const invAlpha = 1 / alphaNorm;
  return [
    clampByte(samplePremulChannel(0) * invAlpha),
    clampByte(samplePremulChannel(1) * invAlpha),
    clampByte(samplePremulChannel(2) * invAlpha),
    clampByte(alpha),
  ];
}

function blendSourceOverPixel(
  target: ImageData,
  index: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number
): void {
  const dstR = target.data[index] ?? 0;
  const dstG = target.data[index + 1] ?? 0;
  const dstB = target.data[index + 2] ?? 0;
  const dstA = target.data[index + 3] ?? 0;

  const srcAlpha = srcA / 255;
  const dstAlpha = dstA / 255;
  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 0) {
    target.data[index] = 0;
    target.data[index + 1] = 0;
    target.data[index + 2] = 0;
    target.data[index + 3] = 0;
    return;
  }

  const srcPremulR = srcR * srcAlpha;
  const srcPremulG = srcG * srcAlpha;
  const srcPremulB = srcB * srcAlpha;
  const dstPremulR = dstR * dstAlpha;
  const dstPremulG = dstG * dstAlpha;
  const dstPremulB = dstB * dstAlpha;

  const outPremulR = srcPremulR + dstPremulR * (1 - srcAlpha);
  const outPremulG = srcPremulG + dstPremulG * (1 - srcAlpha);
  const outPremulB = srcPremulB + dstPremulB * (1 - srcAlpha);

  target.data[index] = clampByte(outPremulR / outAlpha);
  target.data[index + 1] = clampByte(outPremulG / outAlpha);
  target.data[index + 2] = clampByte(outPremulB / outAlpha);
  target.data[index + 3] = clampByte(outAlpha * 255);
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
  if (Math.abs(denom) <= EPSILON) {
    return null;
  }

  const invDenom = 1 / denom;
  const w1 = (v2x * v1y - v1x * v2y) * invDenom;
  const w2 = (v0x * v2y - v2x * v0y) * invDenom;
  const w0 = 1 - w1 - w2;
  return { w0, w1, w2 };
}

function isInsideTriangle(weights: { w0: number; w1: number; w2: number }): boolean {
  return weights.w0 >= -EPSILON && weights.w1 >= -EPSILON && weights.w2 >= -EPSILON;
}

function interpolateSourcePoint(
  weights: { w0: number; w1: number; w2: number },
  source: readonly [TransformPoint, TransformPoint, TransformPoint]
): TransformPoint {
  return {
    x: source[0].x * weights.w0 + source[1].x * weights.w1 + source[2].x * weights.w2,
    y: source[0].y * weights.w0 + source[1].y * weights.w1 + source[2].y * weights.w2,
  };
}

function isInsideSourceBounds(
  point: TransformPoint,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  return (
    point.x >= sourceBounds.x - boundaryPadding &&
    point.y >= sourceBounds.y - boundaryPadding &&
    point.x <= srcRight + boundaryPadding &&
    point.y <= srcBottom + boundaryPadding
  );
}

function shouldUseEdgeAA(
  point: TransformPoint,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  if (!isInsideSourceBounds(point, sourceBounds, srcRight, srcBottom, boundaryPadding)) {
    return true;
  }
  const left = sourceBounds.x - boundaryPadding;
  const top = sourceBounds.y - boundaryPadding;
  const right = srcRight + boundaryPadding;
  const bottom = srcBottom + boundaryPadding;
  const minDistanceToEdge = Math.min(
    point.x - left,
    right - point.x,
    point.y - top,
    bottom - point.y
  );
  return minDistanceToEdge < EDGE_AA_THRESHOLD;
}

function resolveSourcePointForSubpixel(args: {
  point: TransformPoint;
  source: readonly [TransformPoint, TransformPoint, TransformPoint];
  destination: readonly [TransformPoint, TransformPoint, TransformPoint];
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  sourceEdgePadding: number;
}): TransformPoint | null {
  const bary = toBarycentric({
    point: args.point,
    a: args.destination[0],
    b: args.destination[1],
    c: args.destination[2],
  });
  if (!bary) return null;

  const sourcePoint = interpolateSourcePoint(bary, args.source);
  if (
    !isInsideSourceBounds(
      sourcePoint,
      args.sourceBounds,
      args.srcRight,
      args.srcBottom,
      args.sourceEdgePadding
    )
  ) {
    return null;
  }

  return sourcePoint;
}

function sampleTrianglePixel(args: {
  x: number;
  y: number;
  centerBary: { w0: number; w1: number; w2: number };
  triangle: {
    source: readonly [TransformPoint, TransformPoint, TransformPoint];
    destination: readonly [TransformPoint, TransformPoint, TransformPoint];
  };
  sourceImage: ImageData;
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  sourceEdgePadding: number;
  clampSourceSamplingToBounds: boolean;
  selectionMask: ImageData | null;
}): [number, number, number, number] {
  const samplingBounds = args.clampSourceSamplingToBounds ? args.sourceBounds : null;
  const centerSourcePoint = interpolateSourcePoint(args.centerBary, args.triangle.source);
  const useEdgeAA = shouldUseEdgeAA(
    centerSourcePoint,
    args.sourceBounds,
    args.srcRight,
    args.srcBottom,
    args.sourceEdgePadding
  );
  if (!useEdgeAA) {
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, centerSourcePoint.x, centerSourcePoint.y)
      : 255;
    if (maskAlpha <= 0) return [0, 0, 0, 0];

    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      centerSourcePoint.x,
      centerSourcePoint.y,
      samplingBounds
    );
    const mixedAlpha = a * (maskAlpha / 255);
    if (mixedAlpha <= 0) return [0, 0, 0, 0];
    return [r, g, b, mixedAlpha];
  }

  let accumPremulR = 0;
  let accumPremulG = 0;
  let accumPremulB = 0;
  let accumAlpha = 0;
  const sampleCount = EDGE_AA_SUBPIXEL_OFFSETS.length;

  for (const offset of EDGE_AA_SUBPIXEL_OFFSETS) {
    const point = { x: args.x + offset.x, y: args.y + offset.y };
    const sourcePoint = resolveSourcePointForSubpixel({
      point,
      source: args.triangle.source,
      destination: args.triangle.destination,
      sourceBounds: args.sourceBounds,
      srcRight: args.srcRight,
      srcBottom: args.srcBottom,
      sourceEdgePadding: args.sourceEdgePadding,
    });
    if (!sourcePoint) continue;

    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, sourcePoint.x, sourcePoint.y)
      : 255;
    if (maskAlpha <= 0) continue;

    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      sourcePoint.x,
      sourcePoint.y,
      samplingBounds
    );
    const mixedAlpha = a * (maskAlpha / 255);
    if (mixedAlpha <= 0) continue;

    const alphaNorm = mixedAlpha / 255;
    accumPremulR += r * alphaNorm;
    accumPremulG += g * alphaNorm;
    accumPremulB += b * alphaNorm;
    accumAlpha += mixedAlpha;
  }

  if (sampleCount <= 0) return [0, 0, 0, 0];
  const outAlpha = accumAlpha / sampleCount;
  if (outAlpha <= 0) return [0, 0, 0, 0];

  const premulR = accumPremulR / sampleCount;
  const premulG = accumPremulG / sampleCount;
  const premulB = accumPremulB / sampleCount;
  const unpremulScale = 255 / outAlpha;

  return [
    clampByte(premulR * unpremulScale),
    clampByte(premulG * unpremulScale),
    clampByte(premulB * unpremulScale),
    clampByte(outAlpha),
  ];
}

function sampleTriangleMaskAlpha(args: {
  x: number;
  y: number;
  centerBary: { w0: number; w1: number; w2: number };
  triangle: {
    source: readonly [TransformPoint, TransformPoint, TransformPoint];
    destination: readonly [TransformPoint, TransformPoint, TransformPoint];
  };
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  sourceEdgePadding: number;
  selectionMask: ImageData;
}): number {
  const centerSourcePoint = interpolateSourcePoint(args.centerBary, args.triangle.source);
  const useEdgeAA = shouldUseEdgeAA(
    centerSourcePoint,
    args.sourceBounds,
    args.srcRight,
    args.srcBottom,
    args.sourceEdgePadding
  );
  if (!useEdgeAA) {
    return sampleBilinearAlpha(args.selectionMask, centerSourcePoint.x, centerSourcePoint.y);
  }

  let accumAlpha = 0;
  const sampleCount = EDGE_AA_SUBPIXEL_OFFSETS.length;

  for (const offset of EDGE_AA_SUBPIXEL_OFFSETS) {
    const point = { x: args.x + offset.x, y: args.y + offset.y };
    const sourcePoint = resolveSourcePointForSubpixel({
      point,
      source: args.triangle.source,
      destination: args.triangle.destination,
      sourceBounds: args.sourceBounds,
      srcRight: args.srcRight,
      srcBottom: args.srcBottom,
      sourceEdgePadding: args.sourceEdgePadding,
    });
    if (!sourcePoint) continue;
    const alpha = sampleBilinearAlpha(args.selectionMask, sourcePoint.x, sourcePoint.y);
    accumAlpha += alpha;
  }

  if (sampleCount <= 0) return 0;
  return accumAlpha / sampleCount;
}

export function renderWarpTransformedImage(args: {
  sourceImage: ImageData;
  sourceBounds: TransformBounds;
  warp: WarpState;
  selectionMask: ImageData | null;
  baseImage?: ImageData | null;
  selectionProfile?: TransformSelectionProfile;
  sourceEdgePaddingPx?: number;
  clampSourceSamplingToBounds?: boolean;
  subdivisionsX: number;
  subdivisionsY: number;
}): ImageData {
  const output = args.baseImage
    ? new ImageData(
        new Uint8ClampedArray(args.baseImage.data),
        args.baseImage.width,
        args.baseImage.height
      )
    : new ImageData(
        new Uint8ClampedArray(args.sourceImage.data),
        args.sourceImage.width,
        args.sourceImage.height
      );

  const mesh = buildWarpMesh({
    warp: args.warp,
    sourceBounds: args.sourceBounds,
    subdivisionsX: args.subdivisionsX,
    subdivisionsY: args.subdivisionsY,
  });
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const resolvedProfile = args.selectionProfile ?? 'hard-rect';
  const defaultClampSourceSamplingToBounds = args.baseImage
    ? resolvedProfile === 'hard-rect'
    : false;
  const clampSourceSamplingToBounds =
    args.clampSourceSamplingToBounds ?? defaultClampSourceSamplingToBounds;
  const sourceEdgePadding = clampSourceSamplingToBounds
    ? Math.max(0, args.sourceEdgePaddingPx ?? 0.75)
    : 0;

  for (const triangle of mesh.triangles) {
    const minX = Math.max(0, Math.floor(triangle.bounds.x));
    const minY = Math.max(0, Math.floor(triangle.bounds.y));
    const maxX = Math.min(output.width - 1, Math.ceil(triangle.bounds.x + triangle.bounds.width));
    const maxY = Math.min(output.height - 1, Math.ceil(triangle.bounds.y + triangle.bounds.height));

    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const point = { x, y };
        const bary = toBarycentric({
          point,
          a: triangle.destination[0],
          b: triangle.destination[1],
          c: triangle.destination[2],
        });
        if (!bary || !isInsideTriangle(bary)) continue;
        const [r, g, b, a] = sampleTrianglePixel({
          x,
          y,
          centerBary: bary,
          triangle,
          sourceImage: args.sourceImage,
          sourceBounds: args.sourceBounds,
          srcRight,
          srcBottom,
          sourceEdgePadding,
          clampSourceSamplingToBounds,
          selectionMask: args.selectionMask,
        });
        if (a <= 0) continue;

        const outIndex = (y * output.width + x) * 4;
        if (args.baseImage) {
          blendSourceOverPixel(output, outIndex, r, g, b, a);
        } else {
          output.data[outIndex] = clampByte(r);
          output.data[outIndex + 1] = clampByte(g);
          output.data[outIndex + 2] = clampByte(b);
          output.data[outIndex + 3] = clampByte(a);
        }
      }
    }
  }

  return output;
}

export function transformSelectionMaskWarp(args: {
  selectionMask: ImageData;
  sourceBounds: TransformBounds;
  warp: WarpState;
  subdivisionsX: number;
  subdivisionsY: number;
}): ImageData {
  const output = new ImageData(args.selectionMask.width, args.selectionMask.height);
  const mesh = buildWarpMesh({
    warp: args.warp,
    sourceBounds: args.sourceBounds,
    subdivisionsX: args.subdivisionsX,
    subdivisionsY: args.subdivisionsY,
  });
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const sourceEdgePadding = 0;

  for (const triangle of mesh.triangles) {
    const minX = Math.max(0, Math.floor(triangle.bounds.x));
    const minY = Math.max(0, Math.floor(triangle.bounds.y));
    const maxX = Math.min(output.width - 1, Math.ceil(triangle.bounds.x + triangle.bounds.width));
    const maxY = Math.min(output.height - 1, Math.ceil(triangle.bounds.y + triangle.bounds.height));

    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const point = { x, y };
        const bary = toBarycentric({
          point,
          a: triangle.destination[0],
          b: triangle.destination[1],
          c: triangle.destination[2],
        });
        if (!bary || !isInsideTriangle(bary)) continue;
        const alpha = sampleTriangleMaskAlpha({
          x,
          y,
          centerBary: bary,
          triangle,
          sourceBounds: args.sourceBounds,
          srcRight,
          srcBottom,
          sourceEdgePadding,
          selectionMask: args.selectionMask,
        });
        if (alpha <= 0) continue;

        const outIndex = (y * output.width + x) * 4;
        const nextAlpha = Math.max(output.data[outIndex + 3] ?? 0, clampByte(alpha));
        output.data[outIndex] = 0;
        output.data[outIndex + 1] = 0;
        output.data[outIndex + 2] = 0;
        output.data[outIndex + 3] = nextAlpha;
      }
    }
  }

  return output;
}
