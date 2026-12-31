import {
  createCompactSelectionMask,
  createLazySelectionImageData,
  trimCompactAlpha,
} from '@/stores/compactSelectionMask';
import {
  getCompactSelectionMaskFromImageData as compactOf,
  sampleCompactSelectionAlpha,
} from '@/stores/compactSelectionMask';
import type {
  TransformBounds,
  TransformPoint,
  TransformSelectionProfile,
  WarpState,
} from '@/types/transform';
import { buildWarpMesh, type WarpMesh } from './warpMesh';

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
interface RasterClipBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function clampRasterClip(
  bounds: TransformBounds | undefined,
  width: number,
  height: number
): RasterClipBounds | null {
  if (!bounds) {
    return {
      minX: 0,
      minY: 0,
      maxX: Math.max(0, width - 1),
      maxY: Math.max(0, height - 1),
    };
  }
  const minX = Math.max(0, Math.floor(bounds.x));
  const minY = Math.max(0, Math.floor(bounds.y));
  const maxX = Math.min(width - 1, Math.ceil(bounds.x + bounds.width));
  const maxY = Math.min(height - 1, Math.ceil(bounds.y + bounds.height));
  if (maxX < minX || maxY < minY) return null;
  return { minX, minY, maxX, maxY };
}

function copyImageRows(target: ImageData, source: ImageData, clip: RasterClipBounds | null): void {
  if (!clip) return;
  const rowBytes = target.width * 4;
  const copyBytes = (clip.maxX - clip.minX + 1) * 4;
  for (let y = clip.minY; y <= clip.maxY; y += 1) {
    const start = y * rowBytes + clip.minX * 4;
    target.data.set(source.data.subarray(start, start + copyBytes), start);
  }
}

function clearImageRows(target: ImageData, clip: RasterClipBounds | null): void {
  if (!clip) return;
  const rowBytes = target.width * 4;
  const clearBytes = (clip.maxX - clip.minX + 1) * 4;
  for (let y = clip.minY; y <= clip.maxY; y += 1) {
    const start = y * rowBytes + clip.minX * 4;
    target.data.fill(0, start, start + clearBytes);
  }
}

function resolveReusableOutput(
  source: ImageData,
  reusableOutput: ImageData | undefined,
  dirtyRect: TransformBounds | undefined
): ImageData {
  const output =
    reusableOutput &&
    reusableOutput.width === source.width &&
    reusableOutput.height === source.height
      ? reusableOutput
      : new ImageData(new Uint8ClampedArray(source.data), source.width, source.height);
  if (output !== reusableOutput || !dirtyRect) {
    output.data.set(source.data);
    return output;
  }
  copyImageRows(output, source, clampRasterClip(dirtyRect, output.width, output.height));
  return output;
}

export function computeWarpRasterDirtyRect(args: {
  sourceBounds: TransformBounds;
  mesh: WarpMesh;
  canvasWidth: number;
  canvasHeight: number;
  marginPx?: number;
}): TransformBounds | null {
  const margin = Math.max(0, args.marginPx ?? 1);
  const left = Math.max(0, Math.floor(Math.min(args.sourceBounds.x, args.mesh.bounds.x) - margin));
  const top = Math.max(0, Math.floor(Math.min(args.sourceBounds.y, args.mesh.bounds.y) - margin));
  const right = Math.min(
    args.canvasWidth,
    Math.ceil(
      Math.max(
        args.sourceBounds.x + args.sourceBounds.width,
        args.mesh.bounds.x + args.mesh.bounds.width
      ) + margin
    )
  );
  const bottom = Math.min(
    args.canvasHeight,
    Math.ceil(
      Math.max(
        args.sourceBounds.y + args.sourceBounds.height,
        args.mesh.bounds.y + args.mesh.bounds.height
      ) + margin
    )
  );
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function unionTransformBounds(
  first: TransformBounds | null | undefined,
  second: TransformBounds | null | undefined
): TransformBounds | null {
  if (!first) return second ? { ...second } : null;
  if (!second) return { ...first };
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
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
  const compact = compactOf(imageData);
  const read = (xx: number, yy: number) =>
    compact
      ? sampleCompactSelectionAlpha(compact, xx, yy)
      : (imageData.data[(yy * width + xx) * 4 + 3] ?? 0);

  const a00 = read(x0, y0);
  const a10 = read(x1, y0);
  const a01 = read(x0, y1);
  const a11 = read(x1, y1);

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

function toBarycentricAt(
  x: number,
  y: number,
  a: TransformPoint,
  b: TransformPoint,
  c: TransformPoint
): { w0: number; w1: number; w2: number } | null {
  const v0x = b.x - a.x;
  const v0y = b.y - a.y;
  const v1x = c.x - a.x;
  const v1y = c.y - a.y;
  const v2x = x - a.x;
  const v2y = y - a.y;
  const denom = v0x * v1y - v1x * v0y;
  if (Math.abs(denom) <= EPSILON) return null;
  const invDenom = 1 / denom;
  const w1 = (v2x * v1y - v1x * v2y) * invDenom;
  const w2 = (v0x * v2y - v2x * v0y) * invDenom;
  return { w0: 1 - w1 - w2, w1, w2 };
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

function isInsideSourceBoundsXY(
  x: number,
  y: number,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  return (
    x >= sourceBounds.x - boundaryPadding &&
    y >= sourceBounds.y - boundaryPadding &&
    x <= srcRight + boundaryPadding &&
    y <= srcBottom + boundaryPadding
  );
}

function shouldUseEdgeAAXY(
  x: number,
  y: number,
  sourceBounds: TransformBounds,
  srcRight: number,
  srcBottom: number,
  boundaryPadding = 0
): boolean {
  if (!isInsideSourceBoundsXY(x, y, sourceBounds, srcRight, srcBottom, boundaryPadding)) {
    return true;
  }
  const left = sourceBounds.x - boundaryPadding;
  const top = sourceBounds.y - boundaryPadding;
  const right = srcRight + boundaryPadding;
  const bottom = srcBottom + boundaryPadding;
  const minDistanceToEdge = Math.min(x - left, right - x, y - top, bottom - y);
  return minDistanceToEdge < EDGE_AA_THRESHOLD;
}

function resolveSourcePointForSubpixel(args: {
  x: number;
  y: number;
  source: readonly [TransformPoint, TransformPoint, TransformPoint];
  destination: readonly [TransformPoint, TransformPoint, TransformPoint];
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  sourceEdgePadding: number;
}): TransformPoint | null {
  const bary = toBarycentricAt(
    args.x,
    args.y,
    args.destination[0],
    args.destination[1],
    args.destination[2]
  );
  if (!bary) return null;

  const sourcePoint = interpolateSourcePoint(bary, args.source);
  if (
    !isInsideSourceBoundsXY(
      sourcePoint.x,
      sourcePoint.y,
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
  centerW0: number;
  centerW1: number;
  centerW2: number;
  triangle: {
    source: readonly [TransformPoint, TransformPoint, TransformPoint];
    destination: readonly [TransformPoint, TransformPoint, TransformPoint];
  };
  sourceImage: ImageData;
  sourceOrigin?: TransformBounds;
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  sourceEdgePadding: number;
  clampSourceSamplingToBounds: boolean;
  selectionMask: ImageData | null;
}): [number, number, number, number] {
  const ox = args.sourceOrigin?.x ?? 0,
    oy = args.sourceOrigin?.y ?? 0;
  const samplingBounds = args.clampSourceSamplingToBounds
    ? { ...args.sourceBounds, x: args.sourceBounds.x - ox, y: args.sourceBounds.y - oy }
    : null;
  const source0 = args.triangle.source[0];
  const source1 = args.triangle.source[1];
  const source2 = args.triangle.source[2];
  const centerSourceX =
    source0.x * args.centerW0 + source1.x * args.centerW1 + source2.x * args.centerW2;
  const centerSourceY =
    source0.y * args.centerW0 + source1.y * args.centerW1 + source2.y * args.centerW2;
  const useEdgeAA = shouldUseEdgeAAXY(
    centerSourceX,
    centerSourceY,
    args.sourceBounds,
    args.srcRight,
    args.srcBottom,
    args.sourceEdgePadding
  );
  if (!useEdgeAA) {
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, centerSourceX, centerSourceY)
      : 255;
    if (maskAlpha <= 0) return [0, 0, 0, 0];

    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      centerSourceX - ox,
      centerSourceY - oy,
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
    const sourcePoint = resolveSourcePointForSubpixel({
      x: args.x + offset.x,
      y: args.y + offset.y,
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
      sourcePoint.x - ox,
      sourcePoint.y - oy,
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
  centerW0: number;
  centerW1: number;
  centerW2: number;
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
  const source0 = args.triangle.source[0];
  const source1 = args.triangle.source[1];
  const source2 = args.triangle.source[2];
  const centerSourceX =
    source0.x * args.centerW0 + source1.x * args.centerW1 + source2.x * args.centerW2;
  const centerSourceY =
    source0.y * args.centerW0 + source1.y * args.centerW1 + source2.y * args.centerW2;
  const useEdgeAA = shouldUseEdgeAAXY(
    centerSourceX,
    centerSourceY,
    args.sourceBounds,
    args.srcRight,
    args.srcBottom,
    args.sourceEdgePadding
  );
  if (!useEdgeAA) {
    return sampleBilinearAlpha(args.selectionMask, centerSourceX, centerSourceY);
  }

  let accumAlpha = 0;
  const sampleCount = EDGE_AA_SUBPIXEL_OFFSETS.length;

  for (const offset of EDGE_AA_SUBPIXEL_OFFSETS) {
    const sourcePoint = resolveSourcePointForSubpixel({
      x: args.x + offset.x,
      y: args.y + offset.y,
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
  sourceOrigin?: TransformBounds;
  sourceBounds: TransformBounds;
  warp: WarpState;
  selectionMask: ImageData | null;
  baseImage?: ImageData | null;
  selectionProfile?: TransformSelectionProfile;
  sourceEdgePaddingPx?: number;
  clampSourceSamplingToBounds?: boolean;
  subdivisionsX: number;
  subdivisionsY: number;
  dirtyRect?: TransformBounds;
  reusableOutput?: ImageData;
  precomputedMesh?: WarpMesh;
}): ImageData {
  const outputSource = args.baseImage ?? args.sourceImage;
  const output = resolveReusableOutput(outputSource, args.reusableOutput, args.dirtyRect);

  const mesh =
    args.precomputedMesh ??
    buildWarpMesh({
      warp: args.warp,
      sourceBounds: args.sourceBounds,
      subdivisionsX: args.subdivisionsX,
      subdivisionsY: args.subdivisionsY,
    });
  const rasterClip = clampRasterClip(args.dirtyRect, output.width, output.height);
  if (!rasterClip) return output;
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
    const minX = Math.max(rasterClip.minX, Math.floor(triangle.bounds.x));
    const minY = Math.max(rasterClip.minY, Math.floor(triangle.bounds.y));
    const maxX = Math.min(rasterClip.maxX, Math.ceil(triangle.bounds.x + triangle.bounds.width));
    const maxY = Math.min(rasterClip.maxY, Math.ceil(triangle.bounds.y + triangle.bounds.height));
    if (maxX < minX || maxY < minY) continue;

    const aPoint = triangle.destination[0];
    const bPoint = triangle.destination[1];
    const cPoint = triangle.destination[2];
    const v0x = bPoint.x - aPoint.x;
    const v0y = bPoint.y - aPoint.y;
    const v1x = cPoint.x - aPoint.x;
    const v1y = cPoint.y - aPoint.y;
    const denom = v0x * v1y - v1x * v0y;
    if (Math.abs(denom) <= EPSILON) continue;
    const invDenom = 1 / denom;
    const w1StepX = v1y * invDenom;
    const w1StepY = -v1x * invDenom;
    const w2StepX = -v0y * invDenom;
    const w2StepY = v0x * invDenom;
    let rowW1 = ((minX - aPoint.x) * v1y - v1x * (minY - aPoint.y)) * invDenom;
    let rowW2 = (v0x * (minY - aPoint.y) - (minX - aPoint.x) * v0y) * invDenom;

    for (let y = minY; y <= maxY; y += 1) {
      let w1 = rowW1;
      let w2 = rowW2;
      for (let x = minX; x <= maxX; x += 1) {
        const w0 = 1 - w1 - w2;
        if (w0 >= -EPSILON && w1 >= -EPSILON && w2 >= -EPSILON) {
          const [r, g, b, a] = sampleTrianglePixel({
            x,
            y,
            centerW0: w0,
            centerW1: w1,
            centerW2: w2,
            triangle,
            sourceImage: args.sourceImage,
            sourceOrigin: args.sourceOrigin,
            sourceBounds: args.sourceBounds,
            srcRight,
            srcBottom,
            sourceEdgePadding,
            clampSourceSamplingToBounds,
            selectionMask: args.selectionMask,
          });
          if (a > 0) {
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
        w1 += w1StepX;
        w2 += w2StepX;
      }
      rowW1 += w1StepY;
      rowW2 += w2StepY;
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
  reusableOutput?: ImageData;
  precomputedMesh?: WarpMesh;
}): ImageData {
  const { width, height } = args.selectionMask;
  const output =
    args.reusableOutput?.width === width && args.reusableOutput.height === height
      ? args.reusableOutput
      : null;
  if (output) clearImageRows(output, clampRasterClip(undefined, width, height));
  const mesh =
    args.precomputedMesh ??
    buildWarpMesh({
      warp: args.warp,
      sourceBounds: args.sourceBounds,
      subdivisionsX: args.subdivisionsX,
      subdivisionsY: args.subdivisionsY,
    });
  const clip = clampRasterClip(mesh.bounds, width, height);
  const bounds = clip
    ? {
        x: clip.minX,
        y: clip.minY,
        width: clip.maxX - clip.minX + 1,
        height: clip.maxY - clip.minY + 1,
      }
    : null;
  const plane = new Uint8Array(bounds ? bounds.width * bounds.height : 0);
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const sourceEdgePadding = 0;

  for (const triangle of mesh.triangles) {
    const minX = Math.max(0, Math.floor(triangle.bounds.x));
    const minY = Math.max(0, Math.floor(triangle.bounds.y));
    const maxX = Math.min(width - 1, Math.ceil(triangle.bounds.x + triangle.bounds.width));
    const maxY = Math.min(height - 1, Math.ceil(triangle.bounds.y + triangle.bounds.height));
    if (maxX < minX || maxY < minY) continue;

    const aPoint = triangle.destination[0];
    const bPoint = triangle.destination[1];
    const cPoint = triangle.destination[2];
    const v0x = bPoint.x - aPoint.x;
    const v0y = bPoint.y - aPoint.y;
    const v1x = cPoint.x - aPoint.x;
    const v1y = cPoint.y - aPoint.y;
    const denom = v0x * v1y - v1x * v0y;
    if (Math.abs(denom) <= EPSILON) continue;
    const invDenom = 1 / denom;
    const w1StepX = v1y * invDenom;
    const w1StepY = -v1x * invDenom;
    const w2StepX = -v0y * invDenom;
    const w2StepY = v0x * invDenom;
    let rowW1 = ((minX - aPoint.x) * v1y - v1x * (minY - aPoint.y)) * invDenom;
    let rowW2 = (v0x * (minY - aPoint.y) - (minX - aPoint.x) * v0y) * invDenom;

    for (let y = minY; y <= maxY; y += 1) {
      let w1 = rowW1;
      let w2 = rowW2;
      for (let x = minX; x <= maxX; x += 1) {
        const w0 = 1 - w1 - w2;
        if (w0 >= -EPSILON && w1 >= -EPSILON && w2 >= -EPSILON) {
          const alpha = sampleTriangleMaskAlpha({
            x,
            y,
            centerW0: w0,
            centerW1: w1,
            centerW2: w2,
            triangle,
            sourceBounds: args.sourceBounds,
            srcRight,
            srcBottom,
            sourceEdgePadding,
            selectionMask: args.selectionMask,
          });
          if (alpha > 0) {
            if (bounds) {
              const index = (y - bounds.y) * bounds.width + x - bounds.x;
              plane[index] = Math.max(plane[index]!, clampByte(alpha));
              if (output) output.data[(y * width + x) * 4 + 3] = plane[index]!;
            }
          }
        }
        w1 += w1StepX;
        w2 += w2StepX;
      }
      rowW1 += w1StepY;
      rowW2 += w2StepY;
    }
  }

  return (
    output ??
    createLazySelectionImageData(
      trimCompactAlpha(createCompactSelectionMask(width, height, bounds, plane))
    )
  );
}
