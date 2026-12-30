import type { SelectionBounds, SelectionMode, SelectionPoint } from '@/stores/selection';
import {
  buildSelectionGpuR8FromAlphaPlane,
  type SelectionGpuR8Upload,
} from '@/stores/selectionGpuMaskPayload';
import { MARCHING_ANTS_ALPHA_THRESHOLD, traceBinaryMaskToPaths } from '@/utils/selectionAlgorithms';
import {
  blurAlphaChannelRoi,
  clampSelectionBoundsToMask,
  getSelectionFeatherSupportPadding,
} from '@/utils/selectionFeather';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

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
  bounds: SelectionBounds | null;
  path: SelectionPoint[][];
  gpuMaskR8: SelectionGpuR8Upload | null;
  mirrorRevision: number;
}

export interface WorkerAlphaMirrorState {
  width: number;
  height: number;
  alpha: Uint8Array;
  bounds: SelectionBounds | null;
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

function clearAlphaBounds(
  alpha: Uint8Array,
  docWidth: number,
  bounds: SelectionBounds | null
): void {
  if (!bounds) return;
  const startY = Math.max(0, bounds.y);
  const endY = bounds.y + bounds.height;
  const startX = Math.max(0, bounds.x);
  const endX = bounds.x + bounds.width;
  for (let y = startY; y < endY; y += 1) {
    const rowStart = y * docWidth;
    alpha.fill(0, rowStart + startX, rowStart + endX);
  }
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

export function rasterizePathToLocalAlpha(
  path: SelectionPoint[],
  docWidth: number,
  docHeight: number
): LocalAlphaPatch | null {
  if (path.length < 3 || docWidth <= 0 || docHeight <= 0) return null;

  const fastRect = tryRasterizeIntegerAxisAlignedRect(path, docWidth, docHeight);
  if (fastRect) return fastRect;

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

function materializeMaskFromAlphaPlane(
  alpha: Uint8Array,
  docWidth: number,
  docHeight: number,
  bounds: SelectionBounds | null
): ImageData {
  // Intentionally touch only pixels inside `bounds` so OS/V8 lazy zero pages
  // outside `bounds` are never faulted on large canvases.
  const mask = new ImageData(docWidth, docHeight);
  if (!bounds) return mask;
  const startX = bounds.x;
  const endX = bounds.x + bounds.width;
  const startY = bounds.y;
  const endY = bounds.y + bounds.height;

  if (IS_LITTLE_ENDIAN) {
    const out32 = new Uint32Array(mask.data.buffer);
    for (let y = startY; y < endY; y += 1) {
      const rowBase = y * docWidth;
      for (let x = startX; x < endX; x += 1) {
        const a = alpha[rowBase + x]!;
        if (a !== 0) {
          out32[rowBase + x] = 0x00ffffff | (a << 24);
        }
      }
    }
    return mask;
  }

  const out = mask.data;
  for (let y = startY; y < endY; y += 1) {
    const rowBase = y * docWidth;
    for (let x = startX; x < endX; x += 1) {
      const a = alpha[rowBase + x] ?? 0;
      if (a === 0) continue;
      const dst = (rowBase + x) * 4;
      out[dst] = 255;
      out[dst + 1] = 255;
      out[dst + 2] = 255;
      out[dst + 3] = a;
    }
  }
  return mask;
}

export class SelectionMaskWorkerKernel {
  private mirror: WorkerAlphaMirrorState | null = null;
  private nextRevision = 1;

  getMirrorRevision(): number | null {
    return this.mirror ? this.mirror.revision : null;
  }

  getMirrorBounds(): SelectionBounds | null {
    return this.mirror?.bounds ? { ...this.mirror.bounds } : null;
  }

  private ensureMirror(width: number, height: number): WorkerAlphaMirrorState {
    if (!this.mirror || this.mirror.width !== width || this.mirror.height !== height) {
      this.mirror = {
        width,
        height,
        alpha: new Uint8Array(width * height),
        bounds: null,
        revision: 0,
      };
    }
    return this.mirror;
  }

  private allocateRevision(): number {
    const rev = this.nextRevision;
    this.nextRevision += 1;
    return rev;
  }

  seedMirrorFromImageData(mask: ImageData, hintBounds?: SelectionBounds | null): number {
    const mirror = this.ensureMirror(mask.width, mask.height);
    clearAlphaBounds(mirror.alpha, mirror.width, mirror.bounds);

    const scanBounds = hintBounds
      ? clampSelectionBoundsToMask(hintBounds, mask.width, mask.height, 0)
      : { x: 0, y: 0, width: mask.width, height: mask.height };

    if (!scanBounds) {
      mirror.bounds = null;
      mirror.revision = this.allocateRevision();
      return mirror.revision;
    }

    let minX = mask.width;
    let minY = mask.height;
    let maxX = -1;
    let maxY = -1;
    const src = mask.data;
    const startX = scanBounds.x;
    const endX = scanBounds.x + scanBounds.width;
    const startY = scanBounds.y;
    const endY = scanBounds.y + scanBounds.height;

    for (let y = startY; y < endY; y += 1) {
      const rowBase = y * mask.width;
      for (let x = startX; x < endX; x += 1) {
        const a = src[(rowBase + x) * 4 + 3] ?? 0;
        if (a === 0) continue;
        mirror.alpha[rowBase + x] = a;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    mirror.bounds =
      maxX < minX || maxY < minY
        ? null
        : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
    mirror.revision = this.allocateRevision();
    return mirror.revision;
  }

  commitShape(args: {
    shapePatch: LocalAlphaPatch | null;
    mode: SelectionMode;
    featherRadiusPx: number;
    baseMask: ImageData | null;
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
      baseBounds,
      baseRevision,
      skipPathTrace,
      documentWidth,
      documentHeight,
    } = args;

    const mirror = this.ensureMirror(documentWidth, documentHeight);
    const shapePatch =
      args.shapePatch && featherRadiusPx > 0
        ? featherLocalAlphaPatch(args.shapePatch, documentWidth, documentHeight, featherRadiusPx)
        : args.shapePatch;

    const hasMirrorHit =
      mode !== 'new' &&
      baseMask === null &&
      typeof baseRevision === 'number' &&
      mirror.revision === baseRevision;

    const effectiveMode: SelectionMode =
      mode === 'new' || (!hasMirrorHit && baseMask === null) ? 'new' : mode;

    if (effectiveMode === 'new') {
      clearAlphaBounds(mirror.alpha, documentWidth, mirror.bounds);
      if (shapePatch) {
        const sb = shapePatch.bounds;
        for (let y = sb.y; y < sb.y + sb.height; y += 1) {
          const srcStart =
            (y - shapePatch.originY) * shapePatch.width + (sb.x - shapePatch.originX);
          const dstStart = y * documentWidth + sb.x;
          mirror.alpha.set(shapePatch.alpha.subarray(srcStart, srcStart + sb.width), dstStart);
        }
        mirror.bounds = { ...sb };
      } else {
        mirror.bounds = null;
      }
    } else {
      if (!hasMirrorHit && baseMask) {
        this.seedMirrorFromImageData(baseMask, baseBounds);
      }
      this.applyBooleanPatchToMirror(mirror, shapePatch, effectiveMode);
    }

    mirror.revision = this.allocateRevision();
    return this.buildKernelResult(mirror, Boolean(skipPathTrace));
  }

  featherCurrent(args: {
    sourceMask: ImageData | null;
    sourceBounds: SelectionBounds;
    sourceRevision?: number | null;
    radiusPx: number;
    documentWidth: number;
    documentHeight: number;
  }): SelectionMaskKernelResult {
    const { sourceMask, sourceBounds, sourceRevision, radiusPx, documentWidth, documentHeight } =
      args;
    const mirror = this.ensureMirror(documentWidth, documentHeight);
    const hasMirrorHit =
      sourceMask === null &&
      typeof sourceRevision === 'number' &&
      mirror.revision === sourceRevision;

    if (!hasMirrorHit && sourceMask) {
      this.seedMirrorFromImageData(sourceMask, sourceBounds);
    }

    const padding = getSelectionFeatherSupportPadding(radiusPx);
    if (padding > 0) {
      const roi = clampSelectionBoundsToMask(sourceBounds, documentWidth, documentHeight, padding);
      if (!roi) {
        clearAlphaBounds(mirror.alpha, documentWidth, mirror.bounds);
        mirror.bounds = null;
      } else {
        const input = new Uint8ClampedArray(roi.width * roi.height);
        for (let y = 0; y < roi.height; y += 1) {
          const srcStart = (roi.y + y) * documentWidth + roi.x;
          input.set(mirror.alpha.subarray(srcStart, srcStart + roi.width), y * roi.width);
        }
        const blurred = blurAlphaChannelRoi(input, roi.width, roi.height, radiusPx);
        clearAlphaBounds(mirror.alpha, documentWidth, mirror.bounds);
        let minX = documentWidth;
        let minY = documentHeight;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < roi.height; y += 1) {
          const dstRow = (roi.y + y) * documentWidth + roi.x;
          const srcRow = y * roi.width;
          for (let x = 0; x < roi.width; x += 1) {
            const a = blurred[srcRow + x] ?? 0;
            if (a === 0) continue;
            mirror.alpha[dstRow + x] = a;
            const dx = roi.x + x;
            const dy = roi.y + y;
            if (dx < minX) minX = dx;
            if (dx > maxX) maxX = dx;
            if (dy < minY) minY = dy;
            if (dy > maxY) maxY = dy;
          }
        }
        mirror.bounds =
          maxX < minX || maxY < minY
            ? null
            : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
      }
    }

    mirror.revision = this.allocateRevision();
    return this.buildKernelResult(mirror, false);
  }

  private applyBooleanPatchToMirror(
    mirror: WorkerAlphaMirrorState,
    shapePatch: LocalAlphaPatch | null,
    mode: Exclude<SelectionMode, 'new'>
  ): void {
    const docWidth = mirror.width;
    const baseBounds = mirror.bounds;
    const shapeBounds = shapePatch?.bounds ?? null;

    if (mode === 'add') {
      if (!shapePatch || !shapeBounds) return;
      for (let y = shapeBounds.y; y < shapeBounds.y + shapeBounds.height; y += 1) {
        const docRow = y * docWidth;
        const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
        for (let x = shapeBounds.x; x < shapeBounds.x + shapeBounds.width; x += 1) {
          const addA = shapePatch.alpha[patchRow + x] ?? 0;
          if (addA === 0) continue;
          const next = (mirror.alpha[docRow + x] ?? 0) + addA;
          mirror.alpha[docRow + x] = next > 255 ? 255 : next;
        }
      }
      mirror.bounds = unionBounds(baseBounds, shapeBounds);
      return;
    }

    if (mode === 'subtract') {
      if (!baseBounds || !shapePatch || !shapeBounds) return;
      const overlap = intersectBounds(baseBounds, shapeBounds);
      if (!overlap) return;
      for (let y = overlap.y; y < overlap.y + overlap.height; y += 1) {
        const docRow = y * docWidth;
        const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
        for (let x = overlap.x; x < overlap.x + overlap.width; x += 1) {
          const subA = shapePatch.alpha[patchRow + x] ?? 0;
          if (subA === 0) continue;
          const baseA = mirror.alpha[docRow + x] ?? 0;
          mirror.alpha[docRow + x] = baseA > subA ? baseA - subA : 0;
        }
      }
      mirror.bounds = this.tightenBounds(mirror.alpha, docWidth, baseBounds);
      return;
    }

    // intersect
    if (!baseBounds) return;
    const overlap = intersectBounds(baseBounds, shapeBounds);
    if (!overlap || !shapePatch) {
      clearAlphaBounds(mirror.alpha, docWidth, baseBounds);
      mirror.bounds = null;
      return;
    }

    // Clear base pixels outside overlap, and intersect inside overlap.
    const baseRight = baseBounds.x + baseBounds.width;
    const baseBottom = baseBounds.y + baseBounds.height;
    const overlapRight = overlap.x + overlap.width;
    const overlapBottom = overlap.y + overlap.height;
    for (let y = baseBounds.y; y < baseBottom; y += 1) {
      const docRow = y * docWidth;
      if (y < overlap.y || y >= overlapBottom) {
        mirror.alpha.fill(0, docRow + baseBounds.x, docRow + baseRight);
        continue;
      }
      if (overlap.x > baseBounds.x) {
        mirror.alpha.fill(0, docRow + baseBounds.x, docRow + overlap.x);
      }
      if (overlapRight < baseRight) {
        mirror.alpha.fill(0, docRow + overlapRight, docRow + baseRight);
      }
      const patchRow = (y - shapePatch.originY) * shapePatch.width - shapePatch.originX;
      for (let x = overlap.x; x < overlapRight; x += 1) {
        const baseA = mirror.alpha[docRow + x] ?? 0;
        const shapeA = shapePatch.alpha[patchRow + x] ?? 0;
        mirror.alpha[docRow + x] = baseA < shapeA ? baseA : shapeA;
      }
    }
    mirror.bounds = this.tightenBounds(mirror.alpha, docWidth, overlap);
  }

  private tightenBounds(
    alpha: Uint8Array,
    docWidth: number,
    searchBounds: SelectionBounds
  ): SelectionBounds | null {
    let minX = searchBounds.x + searchBounds.width;
    let minY = searchBounds.y + searchBounds.height;
    let maxX = -1;
    let maxY = -1;
    const endX = searchBounds.x + searchBounds.width;
    const endY = searchBounds.y + searchBounds.height;

    for (let y = searchBounds.y; y < endY; y += 1) {
      const docRow = y * docWidth;
      for (let x = searchBounds.x; x < endX; x += 1) {
        if ((alpha[docRow + x] ?? 0) === 0) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) return null;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  private buildKernelResult(
    mirror: WorkerAlphaMirrorState,
    skipPathTrace: boolean
  ): SelectionMaskKernelResult {
    const mask = materializeMaskFromAlphaPlane(
      mirror.alpha,
      mirror.width,
      mirror.height,
      mirror.bounds
    );
    const gpuMaskR8 = buildSelectionGpuR8FromAlphaPlane(
      mirror.alpha,
      mirror.width,
      mirror.height,
      mirror.bounds
    );
    const path =
      skipPathTrace || !mirror.bounds
        ? []
        : traceAlphaPlaneBounded(mirror.alpha, mirror.width, mirror.bounds);
    return {
      mask,
      bounds: mirror.bounds ? { ...mirror.bounds } : null,
      path,
      gpuMaskR8,
      mirrorRevision: mirror.revision,
    };
  }
}
