import type { SelectionBounds, SelectionMode, SelectionPoint } from '@/stores/selection';
import {
  buildCompactSelectionMaskFromImageData,
  buildSelectionGpuR8FromCompactMask,
  createCompactSelectionMask,
  createEmptyCompactSelectionMask,
  createLazySelectionImageData,
  type CompactSelectionMask,
} from '@/stores/compactSelectionMask';
import type { SelectionGpuR8Upload } from '@/stores/selectionGpuMaskPayload';
import { MARCHING_ANTS_ALPHA_THRESHOLD, traceBinaryMaskToPaths } from '@/utils/selectionAlgorithms';
import {
  blurAlphaChannelRoi,
  clampSelectionBoundsToMask,
  getSelectionFeatherSupportPadding,
} from '@/utils/selectionFeather';

export interface LocalAlphaPatch {
  originX: number;
  originY: number;
  width: number;
  height: number;
  alpha: Uint8Array;
  bounds: SelectionBounds;
}

export interface SelectionMaskKernelResult {
  mask: ImageData;
  compactMask: CompactSelectionMask;
  bounds: SelectionBounds | null;
  path: SelectionPoint[][];
  gpuMaskR8: SelectionGpuR8Upload | null;
  mirrorRevision: number;
}

interface WorkerCompactMirrorState {
  compact: CompactSelectionMask;
  revision: number;
}

function unionBounds(a: SelectionBounds | null, b: SelectionBounds | null): SelectionBounds | null {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function intersectBounds(
  a: SelectionBounds | null,
  b: SelectionBounds | null
): SelectionBounds | null {
  if (!a || !b) return null;
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function tryRasterizeIntegerAxisAlignedRect(
  path: SelectionPoint[],
  docWidth: number,
  docHeight: number
): LocalAlphaPatch | null {
  const len = path.length;
  if (len !== 4 && len !== 5) return null;
  if (len === 5 && (path[0]!.x !== path[4]!.x || path[0]!.y !== path[4]!.y)) {
    return null;
  }
  const p0 = path[0]!;
  const p1 = path[1]!;
  const p2 = path[2]!;
  const p3 = path[3]!;
  if (
    !Number.isInteger(p0.x) ||
    !Number.isInteger(p0.y) ||
    !Number.isInteger(p1.x) ||
    !Number.isInteger(p1.y) ||
    !Number.isInteger(p2.x) ||
    !Number.isInteger(p2.y) ||
    !Number.isInteger(p3.x) ||
    !Number.isInteger(p3.y)
  ) {
    return null;
  }
  const horizThenVert = p0.y === p1.y && p1.x === p2.x && p2.y === p3.y && p3.x === p0.x;
  const vertThenHoriz = p0.x === p1.x && p1.y === p2.y && p2.x === p3.x && p3.y === p0.y;
  if (!horizThenVert && !vertThenHoriz) return null;

  const left = Math.max(0, Math.min(p0.x, p2.x));
  const top = Math.max(0, Math.min(p0.y, p2.y));
  const right = Math.min(docWidth, Math.max(p0.x, p2.x));
  const bottom = Math.min(docHeight, Math.max(p0.y, p2.y));
  const w = right - left;
  const h = bottom - top;
  if (w <= 0 || h <= 0) return null;

  const alpha = new Uint8Array(w * h);
  alpha.fill(255);
  return {
    originX: left,
    originY: top,
    width: w,
    height: h,
    alpha,
    bounds: { x: left, y: top, width: w, height: h },
  };
}

export function rasterizePathToLocalAlphaCpu(
  path: SelectionPoint[],
  docWidth: number,
  docHeight: number
): LocalAlphaPatch | null {
  if (path.length < 3 || docWidth <= 0 || docHeight <= 0) return null;
  const fastRect = tryRasterizeIntegerAxisAlignedRect(path, docWidth, docHeight);
  if (fastRect) return fastRect;

  let minX = docWidth;
  let minY = docHeight;
  let maxX = 0;
  let maxY = 0;
  for (const point of path) {
    minX = Math.min(minX, Math.floor(point.x));
    minY = Math.min(minY, Math.floor(point.y));
    maxX = Math.max(maxX, Math.ceil(point.x));
    maxY = Math.max(maxY, Math.ceil(point.y));
  }
  const startX = Math.max(0, minX);
  const startY = Math.max(0, minY);
  const endX = Math.min(docWidth, maxX);
  const endY = Math.min(docHeight, maxY);
  const localW = endX - startX;
  const localH = endY - startY;
  if (localW <= 0 || localH <= 0) return null;

  const isInside = (x: number, y: number): boolean => {
    let inside = false;
    for (
      let index = 0, previous = path.length - 1;
      index < path.length;
      previous = index, index += 1
    ) {
      const a = path[index];
      const b = path[previous];
      if (!a || !b) continue;
      if (a.y > y === b.y > y) continue;
      const crossingX = ((b.x - a.x) * (y - a.y)) / (b.y - a.y || 1e-6) + a.x;
      if (x < crossingX) inside = !inside;
    }
    return inside;
  };

  const alpha = new Uint8Array(localW * localH);
  let bMinX = localW;
  let bMinY = localH;
  let bMaxX = -1;
  let bMaxY = -1;
  for (let ly = 0; ly < localH; ly += 1) {
    const py = startY + ly + 0.5;
    const row = ly * localW;
    for (let lx = 0; lx < localW; lx += 1) {
      if (!isInside(startX + lx + 0.5, py)) continue;
      alpha[row + lx] = 255;
      if (lx < bMinX) bMinX = lx;
      if (lx > bMaxX) bMaxX = lx;
      if (ly < bMinY) bMinY = ly;
      if (ly > bMaxY) bMaxY = ly;
    }
  }
  if (bMaxX < bMinX || bMaxY < bMinY) return null;
  return {
    originX: startX,
    originY: startY,
    width: localW,
    height: localH,
    alpha,
    bounds: {
      x: startX + bMinX,
      y: startY + bMinY,
      width: bMaxX - bMinX + 1,
      height: bMaxY - bMinY + 1,
    },
  };
}

export function rasterizePathToLocalAlpha(
  path: SelectionPoint[],
  docWidth: number,
  docHeight: number
): LocalAlphaPatch | null {
  if (path.length < 3 || docWidth <= 0 || docHeight <= 0) return null;

  const fastRect = tryRasterizeIntegerAxisAlignedRect(path, docWidth, docHeight);
  if (fastRect) return fastRect;

  if (typeof OffscreenCanvas === 'undefined') {
    return rasterizePathToLocalAlphaCpu(path, docWidth, docHeight);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of path) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }

  const originX = Math.max(0, Math.floor(minX) - 1);
  const originY = Math.max(0, Math.floor(minY) - 1);
  const endX = Math.min(docWidth, Math.ceil(maxX) + 2);
  const endY = Math.min(docHeight, Math.ceil(maxY) + 2);
  const localWidth = endX - originX;
  const localHeight = endY - originY;
  if (localWidth <= 0 || localHeight <= 0) return null;

  const canvas = new OffscreenCanvas(localWidth, localHeight);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    throw new Error('Selection feather Worker could not create 2D context');
  }

  const start = path[0];
  if (!start) return null;
  context.fillStyle = 'white';
  context.beginPath();
  context.moveTo(start.x - originX, start.y - originY);
  for (let index = 1; index < path.length; index += 1) {
    const point = path[index];
    if (point) context.lineTo(point.x - originX, point.y - originY);
  }
  context.closePath();
  context.fill();

  const local = context.getImageData(0, 0, localWidth, localHeight);
  return extractLocalAlphaPatchFromRgba(local.data, originX, originY, localWidth, localHeight);
}

export function extractLocalAlphaPatchFromRgba(
  rgba: Uint8ClampedArray,
  originX: number,
  originY: number,
  localWidth: number,
  localHeight: number
): LocalAlphaPatch | null {
  const alpha = new Uint8Array(localWidth * localHeight);
  let bMinX = localWidth;
  let bMinY = localHeight;
  let bMaxX = -1;
  let bMaxY = -1;

  for (let y = 0; y < localHeight; y += 1) {
    const rowOffset = y * localWidth;
    for (let x = 0; x < localWidth; x += 1) {
      const a = rgba[(rowOffset + x) * 4 + 3] ?? 0;
      if (a === 0) continue;
      alpha[rowOffset + x] = a;
      if (x < bMinX) bMinX = x;
      if (x > bMaxX) bMaxX = x;
      if (y < bMinY) bMinY = y;
      if (y > bMaxY) bMaxY = y;
    }
  }

  if (bMaxX < bMinX || bMaxY < bMinY) return null;
  return {
    originX,
    originY,
    width: localWidth,
    height: localHeight,
    alpha,
    bounds: {
      x: originX + bMinX,
      y: originY + bMinY,
      width: bMaxX - bMinX + 1,
      height: bMaxY - bMinY + 1,
    },
  };
}

function cropPatchToCompactMask(
  patch: LocalAlphaPatch,
  docWidth: number,
  docHeight: number
): CompactSelectionMask {
  const sb = patch.bounds;
  const bw = sb.width;
  const bh = sb.height;
  if (
    patch.originX === sb.x &&
    patch.originY === sb.y &&
    patch.width === bw &&
    patch.height === bh
  ) {
    return createCompactSelectionMask(docWidth, docHeight, sb, patch.alpha);
  }
  const compactAlpha = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y += 1) {
    const srcStart = (sb.y + y - patch.originY) * patch.width + (sb.x - patch.originX);
    compactAlpha.set(patch.alpha.subarray(srcStart, srcStart + bw), y * bw);
  }
  return createCompactSelectionMask(docWidth, docHeight, sb, compactAlpha);
}

function tightenLocalAlphaToCompactMask(
  alpha: Uint8Array,
  originX: number,
  originY: number,
  width: number,
  height: number,
  docWidth: number,
  docHeight: number
): CompactSelectionMask {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if ((alpha[row + x] ?? 0) === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  const outW = maxX - minX + 1;
  const outH = maxY - minY + 1;
  const bounds: SelectionBounds = {
    x: originX + minX,
    y: originY + minY,
    width: outW,
    height: outH,
  };
  if (minX === 0 && minY === 0 && outW === width && outH === height) {
    return createCompactSelectionMask(docWidth, docHeight, bounds, alpha);
  }
  const cropped = new Uint8Array(outW * outH);
  for (let y = 0; y < outH; y += 1) {
    const srcStart = (minY + y) * width + minX;
    cropped.set(alpha.subarray(srcStart, srcStart + outW), y * outW);
  }
  return createCompactSelectionMask(docWidth, docHeight, bounds, cropped);
}

function featherLocalAlphaPatch(
  patch: LocalAlphaPatch,
  docWidth: number,
  docHeight: number,
  radiusPx: number
): LocalAlphaPatch | null {
  const padding = getSelectionFeatherSupportPadding(radiusPx);
  if (padding === 0) return patch;

  const roi = clampSelectionBoundsToMask(patch.bounds, docWidth, docHeight, padding);
  if (!roi) return null;

  const input = new Uint8ClampedArray(roi.width * roi.height);
  const srcStartX = Math.max(roi.x, patch.originX);
  const srcStartY = Math.max(roi.y, patch.originY);
  const srcEndX = Math.min(roi.x + roi.width, patch.originX + patch.width);
  const srcEndY = Math.min(roi.y + roi.height, patch.originY + patch.height);

  for (let y = srcStartY; y < srcEndY; y += 1) {
    const srcRow = (y - patch.originY) * patch.width + (srcStartX - patch.originX);
    const dstRow = (y - roi.y) * roi.width + (srcStartX - roi.x);
    input.set(patch.alpha.subarray(srcRow, srcRow + (srcEndX - srcStartX)), dstRow);
  }

  const blurred = blurAlphaChannelRoi(input, roi.width, roi.height, radiusPx);
  const alpha = new Uint8Array(blurred.buffer, blurred.byteOffset, blurred.byteLength);
  let bMinX = roi.width;
  let bMinY = roi.height;
  let bMaxX = -1;
  let bMaxY = -1;
  for (let y = 0; y < roi.height; y += 1) {
    const rowOffset = y * roi.width;
    for (let x = 0; x < roi.width; x += 1) {
      if ((alpha[rowOffset + x] ?? 0) === 0) continue;
      if (x < bMinX) bMinX = x;
      if (x > bMaxX) bMaxX = x;
      if (y < bMinY) bMinY = y;
      if (y > bMaxY) bMaxY = y;
    }
  }
  if (bMaxX < bMinX || bMaxY < bMinY) return null;
  return {
    originX: roi.x,
    originY: roi.y,
    width: roi.width,
    height: roi.height,
    alpha,
    bounds: {
      x: roi.x + bMinX,
      y: roi.y + bMinY,
      width: bMaxX - bMinX + 1,
      height: bMaxY - bMinY + 1,
    },
  };
}

export function traceAlphaPlaneBounded(
  alpha: Uint8Array,
  docWidth: number,
  bounds: SelectionBounds | null
): SelectionPoint[][] {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return [];
  const localW = bounds.width;
  const localH = bounds.height;
  const localThreshold = new Uint8Array(localW * localH);
  let hasThresholdPixel = false;

  for (let y = 0; y < localH; y += 1) {
    const srcRow = (bounds.y + y) * docWidth + bounds.x;
    const dstRow = y * localW;
    for (let x = 0; x < localW; x += 1) {
      if ((alpha[srcRow + x] ?? 0) > MARCHING_ANTS_ALPHA_THRESHOLD) {
        localThreshold[dstRow + x] = 1;
        hasThresholdPixel = true;
      }
    }
  }

  if (!hasThresholdPixel) return [];
  const localPaths = traceBinaryMaskToPaths(localThreshold, localW, localH);
  if (bounds.x === 0 && bounds.y === 0) return localPaths;
  return localPaths.map((contour) =>
    contour.map((pt) => ({
      ...pt,
      x: pt.x + bounds.x,
      y: pt.y + bounds.y,
    }))
  );
}

export function traceCompactMaskContours(compact: CompactSelectionMask): SelectionPoint[][] {
  const bounds = compact.bounds;
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return [];
  if (compact.isFullCanvasSolid) {
    const w = compact.docWidth;
    const h = compact.docHeight;
    return [
      [
        { x: 0, y: 0 },
        { x: w, y: 0 },
        { x: w, y: h },
        { x: 0, y: h },
        { x: 0, y: 0 },
      ],
    ];
  }
  const localW = bounds.width;
  const localH = bounds.height;
  const localThreshold = new Uint8Array(localW * localH);
  let hasThresholdPixel = false;

  for (let i = 0; i < compact.alpha.length; i += 1) {
    if ((compact.alpha[i] ?? 0) > MARCHING_ANTS_ALPHA_THRESHOLD) {
      localThreshold[i] = 1;
      hasThresholdPixel = true;
    }
  }

  if (!hasThresholdPixel) return [];
  const localPaths = traceBinaryMaskToPaths(localThreshold, localW, localH);
  if (bounds.x === 0 && bounds.y === 0) return localPaths;
  return localPaths.map((contour) =>
    contour.map((pt) => ({
      ...pt,
      x: pt.x + bounds.x,
      y: pt.y + bounds.y,
    }))
  );
}

function readCompactPixel(compact: CompactSelectionMask, x: number, y: number): number {
  if (compact.isFullCanvasSolid) return 255;
  const b = compact.bounds;
  if (!b) return 0;
  const lx = x - b.x;
  const ly = y - b.y;
  if (lx < 0 || lx >= b.width || ly < 0 || ly >= b.height) return 0;
  return compact.alpha[ly * b.width + lx] ?? 0;
}

function applyBooleanPatchToCompact(
  base: CompactSelectionMask,
  shapePatch: LocalAlphaPatch | null,
  mode: Exclude<SelectionMode, 'new'>
): CompactSelectionMask {
  const docWidth = base.docWidth;
  const docHeight = base.docHeight;
  const baseBounds = base.bounds;
  const shapeBounds = shapePatch?.bounds ?? null;

  if (mode === 'add') {
    if (!shapePatch || !shapeBounds) return base;
    if (!baseBounds) return cropPatchToCompactMask(shapePatch, docWidth, docHeight);
    if (base.isFullCanvasSolid) return base;
    const union = unionBounds(baseBounds, shapeBounds);
    if (!union) return createEmptyCompactSelectionMask(docWidth, docHeight);
    const out = new Uint8Array(union.width * union.height);
    for (let y = baseBounds.y; y < baseBounds.y + baseBounds.height; y += 1) {
      const srcStart = (y - baseBounds.y) * baseBounds.width;
      const dstStart = (y - union.y) * union.width + (baseBounds.x - union.x);
      out.set(base.alpha.subarray(srcStart, srcStart + baseBounds.width), dstStart);
    }
    for (let y = shapeBounds.y; y < shapeBounds.y + shapeBounds.height; y += 1) {
      const dstRow = (y - union.y) * union.width - union.x;
      const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
      for (let x = shapeBounds.x; x < shapeBounds.x + shapeBounds.width; x += 1) {
        const addA = shapePatch.alpha[patchRow + x] ?? 0;
        if (addA === 0) continue;
        const next = (out[dstRow + x] ?? 0) + addA;
        out[dstRow + x] = next > 255 ? 255 : next;
      }
    }
    return createCompactSelectionMask(docWidth, docHeight, union, out);
  }

  if (mode === 'subtract') {
    if (!baseBounds || !shapePatch || !shapeBounds) return base;
    const overlap = intersectBounds(baseBounds, shapeBounds);
    if (!overlap) return base;
    const out = new Uint8Array(baseBounds.width * baseBounds.height);
    if (base.isFullCanvasSolid) {
      out.fill(255);
    } else {
      out.set(base.alpha);
    }
    for (let y = overlap.y; y < overlap.y + overlap.height; y += 1) {
      const dstRow = (y - baseBounds.y) * baseBounds.width - baseBounds.x;
      const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
      for (let x = overlap.x; x < overlap.x + overlap.width; x += 1) {
        const subA = shapePatch.alpha[patchRow + x] ?? 0;
        if (subA === 0) continue;
        const baseA = out[dstRow + x] ?? 0;
        out[dstRow + x] = baseA > subA ? baseA - subA : 0;
      }
    }
    return tightenLocalAlphaToCompactMask(
      out,
      baseBounds.x,
      baseBounds.y,
      baseBounds.width,
      baseBounds.height,
      docWidth,
      docHeight
    );
  }

  // intersect
  if (!baseBounds || !shapePatch || !shapeBounds) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  const overlap = intersectBounds(baseBounds, shapeBounds);
  if (!overlap) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  const out = new Uint8Array(overlap.width * overlap.height);
  for (let y = overlap.y; y < overlap.y + overlap.height; y += 1) {
    const dstRow = (y - overlap.y) * overlap.width - overlap.x;
    const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
    for (let x = overlap.x; x < overlap.x + overlap.width; x += 1) {
      const baseA = readCompactPixel(base, x, y);
      const shapeA = shapePatch.alpha[patchRow + x] ?? 0;
      out[dstRow + x] = baseA < shapeA ? baseA : shapeA;
    }
  }
  return tightenLocalAlphaToCompactMask(
    out,
    overlap.x,
    overlap.y,
    overlap.width,
    overlap.height,
    docWidth,
    docHeight
  );
}

export class SelectionMaskWorkerKernel {
  private mirror: WorkerCompactMirrorState | null = null;
  private nextRevision = 1;

  getMirrorRevision(): number | null {
    return this.mirror ? this.mirror.revision : null;
  }

  getMirrorBounds(): SelectionBounds | null {
    return this.mirror?.compact.bounds ? { ...this.mirror.compact.bounds } : null;
  }

  private allocateRevision(): number {
    const rev = this.nextRevision;
    this.nextRevision += 1;
    return rev;
  }

  seedMirrorFromCompactMask(compact: CompactSelectionMask): number {
    const rev = this.allocateRevision();
    this.mirror = {
      compact,
      revision: rev,
    };
    return rev;
  }

  seedMirrorFromImageData(mask: ImageData, hintBounds?: SelectionBounds | null): number {
    const compact = buildCompactSelectionMaskFromImageData(mask, hintBounds);
    return this.seedMirrorFromCompactMask(compact);
  }

  commitShape(args: {
    shapePatch: LocalAlphaPatch | null;
    mode: SelectionMode;
    featherRadiusPx: number;
    baseMask: ImageData | null;
    baseCompactMask?: CompactSelectionMask | null;
    baseBounds: SelectionBounds | null;
    baseRevision?: number | null;
    skipPathTrace?: boolean;
    documentWidth: number;
    documentHeight: number;
  }): SelectionMaskKernelResult {
    const {
      mode,
      featherRadiusPx,
      baseMask,
      baseCompactMask = null,
      baseBounds,
      baseRevision,
      skipPathTrace,
      documentWidth,
      documentHeight,
    } = args;

    const shapePatch =
      args.shapePatch && featherRadiusPx > 0
        ? featherLocalAlphaPatch(args.shapePatch, documentWidth, documentHeight, featherRadiusPx)
        : args.shapePatch;

    const hasMirrorHit =
      mode !== 'new' &&
      baseMask === null &&
      baseCompactMask === null &&
      typeof baseRevision === 'number' &&
      this.mirror !== null &&
      this.mirror.revision === baseRevision &&
      this.mirror.compact.docWidth === documentWidth &&
      this.mirror.compact.docHeight === documentHeight;

    const effectiveMode: SelectionMode =
      mode === 'new' || (!hasMirrorHit && baseMask === null && baseCompactMask === null)
        ? 'new'
        : mode;

    let nextCompact: CompactSelectionMask;
    if (effectiveMode === 'new') {
      nextCompact = shapePatch
        ? cropPatchToCompactMask(shapePatch, documentWidth, documentHeight)
        : createEmptyCompactSelectionMask(documentWidth, documentHeight);
    } else {
      let baseCompact: CompactSelectionMask;
      if (hasMirrorHit && this.mirror) {
        baseCompact = this.mirror.compact;
      } else if (baseCompactMask) {
        baseCompact = baseCompactMask;
      } else {
        baseCompact = buildCompactSelectionMaskFromImageData(baseMask!, baseBounds);
      }
      nextCompact = applyBooleanPatchToCompact(baseCompact, shapePatch, effectiveMode);
    }

    const revision = this.seedMirrorFromCompactMask(nextCompact);
    return this.buildKernelResult(nextCompact, revision, Boolean(skipPathTrace));
  }

  featherCurrent(args: {
    sourceMask: ImageData | null;
    sourceCompactMask?: CompactSelectionMask | null;
    sourceBounds: SelectionBounds;
    sourceRevision?: number | null;
    radiusPx: number;
    documentWidth: number;
    documentHeight: number;
  }): SelectionMaskKernelResult {
    const {
      sourceMask,
      sourceCompactMask = null,
      sourceBounds,
      sourceRevision,
      radiusPx,
      documentWidth,
      documentHeight,
    } = args;

    const hasMirrorHit =
      sourceMask === null &&
      sourceCompactMask === null &&
      typeof sourceRevision === 'number' &&
      this.mirror !== null &&
      this.mirror.revision === sourceRevision &&
      this.mirror.compact.docWidth === documentWidth &&
      this.mirror.compact.docHeight === documentHeight;

    let baseCompact: CompactSelectionMask;
    if (hasMirrorHit && this.mirror) {
      baseCompact = this.mirror.compact;
    } else if (sourceCompactMask) {
      baseCompact = sourceCompactMask;
    } else if (sourceMask) {
      baseCompact = buildCompactSelectionMaskFromImageData(sourceMask, sourceBounds);
    } else {
      baseCompact = createEmptyCompactSelectionMask(documentWidth, documentHeight);
    }

    const padding = getSelectionFeatherSupportPadding(radiusPx);
    let nextCompact = baseCompact;
    if (padding > 0) {
      const roi = clampSelectionBoundsToMask(sourceBounds, documentWidth, documentHeight, padding);
      if (!roi) {
        nextCompact = createEmptyCompactSelectionMask(documentWidth, documentHeight);
      } else {
        const input = new Uint8ClampedArray(roi.width * roi.height);
        if (baseCompact.isFullCanvasSolid) {
          input.fill(255);
        } else if (baseCompact.bounds) {
          const cb = baseCompact.bounds;
          const copyLeft = Math.max(roi.x, cb.x);
          const copyTop = Math.max(roi.y, cb.y);
          const copyRight = Math.min(roi.x + roi.width, cb.x + cb.width);
          const copyBottom = Math.min(roi.y + roi.height, cb.y + cb.height);
          const copyW = copyRight - copyLeft;
          if (copyW > 0 && copyBottom > copyTop) {
            for (let y = copyTop; y < copyBottom; y += 1) {
              const srcStart = (y - cb.y) * cb.width + (copyLeft - cb.x);
              const dstStart = (y - roi.y) * roi.width + (copyLeft - roi.x);
              input.set(baseCompact.alpha.subarray(srcStart, srcStart + copyW), dstStart);
            }
          }
        }
        const blurred = blurAlphaChannelRoi(input, roi.width, roi.height, radiusPx);
        const blurredU8 = new Uint8Array(blurred.buffer, blurred.byteOffset, blurred.byteLength);
        nextCompact = tightenLocalAlphaToCompactMask(
          blurredU8,
          roi.x,
          roi.y,
          roi.width,
          roi.height,
          documentWidth,
          documentHeight
        );
      }
    }

    const revision = this.seedMirrorFromCompactMask(nextCompact);
    return this.buildKernelResult(nextCompact, revision, false);
  }

  private buildKernelResult(
    compact: CompactSelectionMask,
    revision: number,
    skipPathTrace: boolean
  ): SelectionMaskKernelResult {
    const mask = createLazySelectionImageData(compact);
    const gpuMaskR8 = buildSelectionGpuR8FromCompactMask(compact);
    const path = skipPathTrace || !compact.bounds ? [] : traceCompactMaskContours(compact);
    return {
      mask,
      compactMask: compact,
      bounds: compact.bounds ? { ...compact.bounds } : null,
      path,
      gpuMaskR8,
      mirrorRevision: revision,
    };
  }
}
