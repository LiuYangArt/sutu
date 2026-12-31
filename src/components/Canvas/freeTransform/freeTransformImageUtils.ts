import { createCompactSelectionMask } from '@/stores/compactSelectionMask';
import {
  getCompactSelectionMaskFromImageData as compactOf,
  sampleCompactSelectionAlpha,
} from '@/stores/compactSelectionMask';
import {
  createLazySelectionImageData,
  trimCompactAlpha,
  scanCompactAlpha,
} from '@/stores/compactSelectionMask';
import type { TransformBounds, TransformPoint, TransformSelectionProfile } from '@/types/transform';
import {
  clampBoundsToCanvas,
  createQuadFromBounds,
  invertHomography,
  projectPointByHomography,
  solveHomography,
} from '../transformMath';

const HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX = 0.5;
const EDGE_AA_SUBPIXEL_OFFSETS: ReadonlyArray<TransformPoint> = [
  { x: -0.25, y: -0.25 },
  { x: 0.25, y: -0.25 },
  { x: -0.25, y: 0.25 },
  { x: 0.25, y: 0.25 },
];
const EDGE_AA_THRESHOLD = 0.75;

export function cloneImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

export function hasAnyPixelDifference(a: ImageData, b: ImageData): boolean {
  if (a.width !== b.width || a.height !== b.height) return true;
  const len = a.data.length;
  if (len !== b.data.length) return true;
  for (let i = 0; i < len; i += 1) {
    if (a.data[i] !== b.data[i]) return true;
  }
  return false;
}

function createCanvasFromImageData(imageData: ImageData): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

export function offsetImageData(source: ImageData, offsetX: number, offsetY: number): ImageData {
  if (offsetX === 0 && offsetY === 0) {
    return cloneImageData(source);
  }
  const canvas = createCanvasFromImageData(source);
  if (!canvas) {
    return cloneImageData(source);
  }
  const outCanvas = document.createElement('canvas');
  outCanvas.width = source.width;
  outCanvas.height = source.height;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!outCtx) {
    return cloneImageData(source);
  }
  outCtx.clearRect(0, 0, source.width, source.height);
  outCtx.drawImage(canvas, offsetX, offsetY);
  return outCtx.getImageData(0, 0, source.width, source.height);
}

export function computeAlphaBounds(imageData: ImageData): TransformBounds | null {
  const plane = compactOf(imageData);
  if (plane) {
    const b = plane.bounds;
    if (!b || plane.isFullCanvasSolid) return b;
    // The compact rectangle can be conservative. A nonzero pixel on every side proves tightness.
    const { alpha } = plane;
    const { width: w, height: h } = b;
    let top = false,
      bottom = false,
      left = false,
      right = false;
    for (let x = 0; x < w && !(top && bottom); x++) {
      top ||= !!alpha[x];
      bottom ||= !!alpha[(h - 1) * w + x];
    }
    for (let y = 0; y < h && !(left && right); y++) {
      left ||= !!alpha[y * w];
      right ||= !!alpha[(y + 1) * w - 1];
    }
    return top && bottom && left && right ? { ...b } : scanCompactAlpha(plane).bounds;
  }
  const { width, height, data } = imageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function unionBounds(
  a: TransformBounds | null,
  b: TransformBounds | null
): TransformBounds | null {
  if (!a) return b;
  if (!b) return a;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function applyMaskClear(imageData: ImageData, selectionMask: ImageData | null): void {
  if (!selectionMask) return;
  const width = Math.min(imageData.width, selectionMask.width);
  const height = Math.min(imageData.height, selectionMask.height);
  const compact = compactOf(selectionMask);
  const bounds = compact?.bounds;
  const right = bounds ? Math.min(width, bounds.x + bounds.width) : compact ? 0 : width;
  const bottom = bounds ? Math.min(height, bounds.y + bounds.height) : compact ? 0 : height;
  for (let y = bounds?.y ?? 0; y < bottom; y++) {
    for (let x = bounds?.x ?? 0; x < right; x++) {
      const maskAlpha = compact
        ? sampleCompactSelectionAlpha(compact, x, y)
        : (selectionMask.data[(y * selectionMask.width + x) * 4 + 3] ?? 0);
      if (maskAlpha <= 0) continue;
      const i = (y * imageData.width + x) * 4;
      const remain = (255 - maskAlpha) / 255;
      imageData.data[i + 3] = Math.round((imageData.data[i + 3] ?? 0) * remain);
    }
  }
}

export function clearRectInImageData(imageData: ImageData, bounds: TransformBounds): void {
  const left = Math.max(0, Math.floor(bounds.x));
  const top = Math.max(0, Math.floor(bounds.y));
  const right = Math.min(imageData.width, Math.ceil(bounds.x + bounds.width));
  const bottom = Math.min(imageData.height, Math.ceil(bounds.y + bounds.height));
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const i = (y * imageData.width + x) * 4;
      imageData.data[i] = 0;
      imageData.data[i + 1] = 0;
      imageData.data[i + 2] = 0;
      imageData.data[i + 3] = 0;
    }
  }
}

export function buildProjectiveBaseImage(
  beforeImage: ImageData,
  sourceBounds: TransformBounds
): ImageData {
  const base = cloneImageData(beforeImage);
  clearRectInImageData(base, sourceBounds);
  return base;
}

export function splitImageBySelectionMask(
  sourceImage: ImageData,
  selectionMask: ImageData,
  region?: TransformBounds
): { baseImage: ImageData; floatingImage: ImageData } {
  const baseImage = cloneImageData(sourceImage);
  const floatingImage = new ImageData(
    region?.width ?? sourceImage.width,
    region?.height ?? sourceImage.height
  );
  const width = Math.min(sourceImage.width, selectionMask.width);
  const height = Math.min(sourceImage.height, selectionMask.height);
  const compact = compactOf(selectionMask);
  const bounds = region ?? compact?.bounds;
  const right = bounds ? Math.min(width, bounds.x + bounds.width) : compact ? 0 : width;
  const bottom = bounds ? Math.min(height, bounds.y + bounds.height) : compact ? 0 : height;
  for (let y = bounds?.y ?? 0; y < bottom; y++) {
    for (let x = bounds?.x ?? 0; x < right; x++) {
      const i = (y * sourceImage.width + x) * 4;
      const maskAlpha = compact
        ? sampleCompactSelectionAlpha(compact, x, y)
        : (selectionMask.data[(y * selectionMask.width + x) * 4 + 3] ?? 0);
      if (maskAlpha <= 0) continue;
      const maskFactor = maskAlpha / 255;
      const remainFactor = 1 - maskFactor;
      const sourceAlpha = sourceImage.data[i + 3] ?? 0;

      baseImage.data[i + 3] = Math.round(sourceAlpha * remainFactor);

      const local = region ? ((y - region.y) * region.width + x - region.x) * 4 : i;
      floatingImage.data[local] = sourceImage.data[i] ?? 0;
      floatingImage.data[local + 1] = sourceImage.data[i + 1] ?? 0;
      floatingImage.data[local + 2] = sourceImage.data[i + 2] ?? 0;
      floatingImage.data[local + 3] = Math.round(sourceAlpha * maskFactor);
    }
  }

  return { baseImage, floatingImage };
}

export function createLocalFloatingSelectionOwner(args: {
  localSource?: boolean;
  sourceImage: ImageData;
  selectionMask: ImageData;
  sourceBounds: TransformBounds;
}): { mask: ImageData; floatingCanvas: HTMLCanvasElement } {
  const left = Math.max(0, Math.floor(args.sourceBounds.x));
  const top = Math.max(0, Math.floor(args.sourceBounds.y));
  const width = Math.max(1, Math.ceil(args.sourceBounds.width));
  const height = Math.max(1, Math.ceil(args.sourceBounds.height));
  const mask = new ImageData(width, height);
  const floating = new ImageData(width, height);

  const compact = compactOf(args.selectionMask);
  const region = compact?.bounds;
  if (
    args.localSource &&
    region &&
    !compact.isFullCanvasSolid &&
    region.x === left &&
    region.y === top &&
    region.width === width &&
    region.height === height &&
    args.sourceImage.width === width &&
    args.sourceImage.height === height
  ) {
    const pixels = floating.data;
    pixels.set(args.sourceImage.data);
    const rgba = mask.data;
    const alpha = compact.alpha;
    for (let i = 0; i < alpha.length; i++) {
      const a = alpha[i]!,
        p = i * 4;
      if (a) {
        rgba[p] = rgba[p + 1] = rgba[p + 2] = 255;
        rgba[p + 3] = a;
      }
      pixels[p + 3] = Math.round((pixels[p + 3]! * a) / 255);
    }
    const floatingCanvas = createCanvasFromImageData(floating);
    if (!floatingCanvas) throw new Error('Failed to create floating selection canvas');
    return { mask, floatingCanvas };
  }
  for (let y = 0; y < height; y += 1) {
    const sourceY = top + y;
    if (
      (args.localSource ? y : sourceY) >= args.sourceImage.height ||
      sourceY >= args.selectionMask.height
    )
      continue;
    for (let x = 0; x < width; x += 1) {
      const sourceX = left + x;
      if (
        (args.localSource ? x : sourceX) >= args.sourceImage.width ||
        sourceX >= args.selectionMask.width
      )
        continue;
      const sourceIndex = args.localSource
        ? (y * args.sourceImage.width + x) * 4
        : (sourceY * args.sourceImage.width + sourceX) * 4;

      const maskIndex = (sourceY * args.selectionMask.width + sourceX) * 4;
      const localIndex = (y * width + x) * 4;
      const maskAlpha = compact
        ? sampleCompactSelectionAlpha(compact, sourceX, sourceY)
        : (args.selectionMask.data[maskIndex + 3] ?? 0);
      mask.data[localIndex] = compact
        ? maskAlpha
          ? 255
          : 0
        : (args.selectionMask.data[maskIndex] ?? 0);
      mask.data[localIndex + 1] = compact
        ? maskAlpha
          ? 255
          : 0
        : (args.selectionMask.data[maskIndex + 1] ?? 0);
      mask.data[localIndex + 2] = compact
        ? maskAlpha
          ? 255
          : 0
        : (args.selectionMask.data[maskIndex + 2] ?? 0);
      mask.data[localIndex + 3] = maskAlpha;
      floating.data[localIndex] = args.sourceImage.data[sourceIndex] ?? 0;
      floating.data[localIndex + 1] = args.sourceImage.data[sourceIndex + 1] ?? 0;
      floating.data[localIndex + 2] = args.sourceImage.data[sourceIndex + 2] ?? 0;
      floating.data[localIndex + 3] = Math.round(
        ((args.sourceImage.data[sourceIndex + 3] ?? 0) * maskAlpha) / 255
      );
    }
  }

  const floatingCanvas = createCanvasFromImageData(floating);
  if (!floatingCanvas) {
    throw new Error('Failed to create local floating selection canvas');
  }
  return { mask, floatingCanvas };
}

export function materializeFloatingSessionCanvas(args: {
  floatingCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
}): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = args.canvasWidth;
  canvas.height = args.canvasHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Failed to materialize floating selection canvas');
  }
  ctx.drawImage(
    args.floatingCanvas,
    Math.round(args.sourceBounds.x + args.offsetX),
    Math.round(args.sourceBounds.y + args.offsetY)
  );
  return canvas;
}
export function normalizeMaskToBinary(mask: ImageData, threshold = 127): ImageData {
  const compact = compactOf(mask);
  if (compact) return createLazySelectionImageData(trimCompactAlpha(compact, threshold));
  const output = new ImageData(mask.width, mask.height);
  for (let i = 0; i < mask.data.length; i += 4) {
    const alpha = mask.data[i + 3] ?? 0;
    if (alpha > threshold) {
      output.data[i] = 255;
      output.data[i + 1] = 255;
      output.data[i + 2] = 255;
      output.data[i + 3] = 255;
    } else {
      output.data[i] = 0;
      output.data[i + 1] = 0;
      output.data[i + 2] = 0;
      output.data[i + 3] = 0;
    }
  }
  return output;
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
  clampBounds?: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  } | null
): [number, number, number, number] {
  const width = imageData.width;
  const height = imageData.height;
  if (width <= 0 || height <= 0) return [0, 0, 0, 0];

  const minX = clampBounds ? Math.max(0, Math.min(width - 1, clampBounds.minX)) : 0;
  const minY = clampBounds ? Math.max(0, Math.min(height - 1, clampBounds.minY)) : 0;
  const maxX = clampBounds ? Math.max(minX, Math.min(width - 1, clampBounds.maxX)) : width - 1;
  const maxY = clampBounds ? Math.max(minY, Math.min(height - 1, clampBounds.maxY)) : height - 1;

  if (!clampBounds && (x < minX || y < minY || x > maxX || y > maxY)) return [0, 0, 0, 0];
  const sampleX = Math.max(minX, Math.min(maxX, x));
  const sampleY = Math.max(minY, Math.min(maxY, y));
  const x0 = Math.max(minX, Math.min(maxX, Math.floor(sampleX)));
  const y0 = Math.max(minY, Math.min(maxY, Math.floor(sampleY)));
  const x1 = Math.max(minX, Math.min(maxX, x0 + 1));
  const y1 = Math.max(minY, Math.min(maxY, y0 + 1));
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

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}

function blendSourceOverPixel(
  imageData: ImageData,
  pixelIndex: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number
): void {
  const clampedSrcA = clampByte(srcA);
  if (clampedSrcA <= 0) return;
  const srcAlpha = clampedSrcA / 255;

  const dstR = imageData.data[pixelIndex] ?? 0;
  const dstG = imageData.data[pixelIndex + 1] ?? 0;
  const dstB = imageData.data[pixelIndex + 2] ?? 0;
  const dstAByte = imageData.data[pixelIndex + 3] ?? 0;
  const dstAlpha = dstAByte / 255;

  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 1e-8) {
    imageData.data[pixelIndex] = 0;
    imageData.data[pixelIndex + 1] = 0;
    imageData.data[pixelIndex + 2] = 0;
    imageData.data[pixelIndex + 3] = 0;
    return;
  }

  const outPremulR = srcR * srcAlpha + dstR * dstAlpha * (1 - srcAlpha);
  const outPremulG = srcG * srcAlpha + dstG * dstAlpha * (1 - srcAlpha);
  const outPremulB = srcB * srcAlpha + dstB * dstAlpha * (1 - srcAlpha);
  const unpremul = 1 / outAlpha;

  imageData.data[pixelIndex] = clampByte(outPremulR * unpremul);
  imageData.data[pixelIndex + 1] = clampByte(outPremulG * unpremul);
  imageData.data[pixelIndex + 2] = clampByte(outPremulB * unpremul);
  imageData.data[pixelIndex + 3] = clampByte(outAlpha * 255);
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

function sampleProjectivePixel(args: {
  inverse: readonly number[];
  dstX: number;
  dstY: number;
  sourceImage: ImageData;
  sourceOrigin?: TransformBounds;
  sourceBounds: TransformBounds;
  srcRight: number;
  srcBottom: number;
  selectionMask: ImageData | null;
  sourceEdgePadding: number;
  clampSourceSamplingToBounds: boolean;
}): [number, number, number, number] {
  const ox = args.sourceOrigin?.x ?? 0,
    oy = args.sourceOrigin?.y ?? 0;
  const samplingBounds = args.clampSourceSamplingToBounds
    ? {
        minX: args.sourceBounds.x - ox,
        minY: args.sourceBounds.y - oy,
        maxX: args.srcRight - ox,
        maxY: args.srcBottom - oy,
      }
    : null;
  const centerProjected = projectPointByHomography(args.inverse, {
    x: args.dstX,
    y: args.dstY,
  });
  if (
    centerProjected &&
    !shouldUseEdgeAA(
      centerProjected,
      args.sourceBounds,
      args.srcRight,
      args.srcBottom,
      args.sourceEdgePadding
    )
  ) {
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, centerProjected.x, centerProjected.y)
      : 255;
    if (maskAlpha <= 0) return [0, 0, 0, 0];
    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      centerProjected.x - ox,
      centerProjected.y - oy,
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

  for (const offset of EDGE_AA_SUBPIXEL_OFFSETS) {
    const projected = projectPointByHomography(args.inverse, {
      x: args.dstX + offset.x,
      y: args.dstY + offset.y,
    });
    if (!projected) continue;
    if (
      !isInsideSourceBounds(
        projected,
        args.sourceBounds,
        args.srcRight,
        args.srcBottom,
        args.sourceEdgePadding
      )
    ) {
      continue;
    }
    const maskAlpha = args.selectionMask
      ? sampleBilinearAlpha(args.selectionMask, projected.x, projected.y)
      : 255;
    if (maskAlpha <= 0) continue;

    const [r, g, b, a] = sampleBilinearRgba(
      args.sourceImage,
      projected.x - ox,
      projected.y - oy,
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

  const sampleCount = EDGE_AA_SUBPIXEL_OFFSETS.length;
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

export function renderProjectiveTransformedImage(args: {
  sourceImage: ImageData;
  sourceOrigin?: TransformBounds;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  selectionMask: ImageData | null;
  baseImage?: ImageData | null;
  selectionProfile?: TransformSelectionProfile;
}): ImageData {
  const hasBaseImage = !!args.baseImage;
  const output = args.baseImage ? cloneImageData(args.baseImage) : cloneImageData(args.sourceImage);
  if (!args.baseImage) {
    applyMaskClear(output, args.selectionMask);
  }
  if (!args.baseImage && !args.selectionMask) {
    clearRectInImageData(output, args.sourceBounds);
  }

  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const forward = solveHomography(sourceQuad, args.quad);
  const inverse = forward ? invertHomography(forward) : null;
  if (!inverse) {
    return output;
  }

  const dstBounds = clampBoundsToCanvas(
    {
      x: Math.floor(Math.min(...args.quad.map((point) => point.x))),
      y: Math.floor(Math.min(...args.quad.map((point) => point.y))),
      width:
        Math.ceil(Math.max(...args.quad.map((point) => point.x))) -
        Math.floor(Math.min(...args.quad.map((point) => point.x))),
      height:
        Math.ceil(Math.max(...args.quad.map((point) => point.y))) -
        Math.floor(Math.min(...args.quad.map((point) => point.y))),
    },
    output.width,
    output.height
  );
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const clampSourceSamplingToBounds =
    hasBaseImage && (args.selectionProfile ?? 'hard-rect') === 'hard-rect';
  const sourceEdgePadding = clampSourceSamplingToBounds
    ? HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX
    : 0;
  const dstRight = dstBounds.x + dstBounds.width;
  const dstBottom = dstBounds.y + dstBounds.height;

  for (let y = Math.floor(dstBounds.y); y < dstBottom; y += 1) {
    for (let x = Math.floor(dstBounds.x); x < dstRight; x += 1) {
      const [r, g, b, a] = sampleProjectivePixel({
        inverse,
        dstX: x,
        dstY: y,
        sourceImage: args.sourceImage,
        sourceOrigin: args.sourceOrigin,
        sourceBounds: args.sourceBounds,
        srcRight,
        srcBottom,
        selectionMask: args.selectionMask,
        sourceEdgePadding,
        clampSourceSamplingToBounds,
      });
      if (a <= 0) continue;
      const outIndex = (y * output.width + x) * 4;
      if (hasBaseImage) {
        blendSourceOverPixel(output, outIndex, r, g, b, a);
      } else {
        output.data[outIndex] = Math.round(r);
        output.data[outIndex + 1] = Math.round(g);
        output.data[outIndex + 2] = Math.round(b);
        output.data[outIndex + 3] = Math.round(a);
      }
    }
  }

  return output;
}

export function transformSelectionMaskProjective(args: {
  selectionMask: ImageData;
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
}): ImageData {
  const sourceQuad = createQuadFromBounds(args.sourceBounds);
  const isIdentity =
    args.quad.length === sourceQuad.length &&
    args.quad.every((point, index) => {
      const src = sourceQuad[index];
      if (!src) return false;
      return Math.abs(point.x - src.x) <= 1e-6 && Math.abs(point.y - src.y) <= 1e-6;
    });
  if (isIdentity) {
    if (compactOf(args.selectionMask)) return args.selectionMask;
    return new ImageData(
      new Uint8ClampedArray(args.selectionMask.data),
      args.selectionMask.width,
      args.selectionMask.height
    );
  }

  const { width, height } = args.selectionMask;
  const forward = solveHomography(sourceQuad, args.quad);
  const inverse = forward ? invertHomography(forward) : null;
  if (!inverse) {
    throw new Error('Singular transform geometry');
  }

  const dstBounds = clampBoundsToCanvas(
    {
      x: Math.floor(Math.min(...args.quad.map((point) => point.x))),
      y: Math.floor(Math.min(...args.quad.map((point) => point.y))),
      width:
        Math.ceil(Math.max(...args.quad.map((point) => point.x))) -
        Math.floor(Math.min(...args.quad.map((point) => point.x))),
      height:
        Math.ceil(Math.max(...args.quad.map((point) => point.y))) -
        Math.floor(Math.min(...args.quad.map((point) => point.y))),
    },
    width,
    height
  );
  const plane = new Uint8Array(dstBounds.width * dstBounds.height);
  const srcRight = args.sourceBounds.x + args.sourceBounds.width - 1;
  const srcBottom = args.sourceBounds.y + args.sourceBounds.height - 1;
  const dstRight = dstBounds.x + dstBounds.width;
  const dstBottom = dstBounds.y + dstBounds.height;

  for (let y = Math.floor(dstBounds.y); y < dstBottom; y += 1) {
    for (let x = Math.floor(dstBounds.x); x < dstRight; x += 1) {
      const projected = projectPointByHomography(inverse, { x, y });
      if (!projected) continue;
      if (
        projected.x < args.sourceBounds.x ||
        projected.y < args.sourceBounds.y ||
        projected.x > srcRight ||
        projected.y > srcBottom
      ) {
        continue;
      }
      const alpha = sampleBilinearAlpha(args.selectionMask, projected.x, projected.y);
      if (alpha <= 0) continue;
      plane[(y - dstBounds.y) * dstBounds.width + x - dstBounds.x] = Math.round(alpha);
    }
  }
  return createLazySelectionImageData(
    trimCompactAlpha(createCompactSelectionMask(width, height, dstBounds, plane))
  );
}

export function maskBounds(mask: ImageData): TransformBounds | null {
  return computeAlphaBounds(mask);
}
