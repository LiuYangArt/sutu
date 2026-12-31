import type { SelectionBounds } from './selection';
import {
  alignSelectionR8BytesPerRow,
  selectionBoundsToUploadRect,
  type SelectionGpuR8Upload,
} from './selectionGpuMaskPayload';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

const COMPACT_MASK_SYMBOL = Symbol.for('sutu.compactSelectionMask');
const LAZY_MATERIALIZED_SYMBOL = Symbol.for('sutu.lazySelectionImageDataMaterialized');

export interface CompactSelectionMask {
  readonly docWidth: number;
  readonly docHeight: number;
  readonly bounds: SelectionBounds | null;
  /**
   * Compact single-channel R8 alpha plane covering ONLY `bounds`
   * (`bounds.width * bounds.height` bytes). Empty when `bounds === null` or
   * `isFullCanvasSolid === true` (0-byte fast path for Select All).
   */
  readonly alpha: Uint8Array;
  /**
   * True when every pixel in [0, docWidth) x [0, docHeight) has alpha === 255.
   */
  readonly isFullCanvasSolid?: boolean;
}

export interface CompactSelectionMaskTransferPayload {
  docWidth: number;
  docHeight: number;
  bounds: SelectionBounds | null;
  buffer: ArrayBuffer;
  isFullCanvasSolid?: boolean;
}

interface LazySelectionImageDataInternal extends ImageData {
  readonly [COMPACT_MASK_SYMBOL]: CompactSelectionMask;
  readonly [LAZY_MATERIALIZED_SYMBOL]: () => boolean;
}

export function createEmptyCompactSelectionMask(
  docWidth: number,
  docHeight: number
): CompactSelectionMask {
  return {
    docWidth: Math.max(1, Math.floor(docWidth)),
    docHeight: Math.max(1, Math.floor(docHeight)),
    bounds: null,
    alpha: new Uint8Array(0),
    isFullCanvasSolid: false,
  };
}

export function createFullCanvasCompactSelectionMask(
  docWidth: number,
  docHeight: number
): CompactSelectionMask {
  const safeW = Math.max(1, Math.floor(docWidth));
  const safeH = Math.max(1, Math.floor(docHeight));
  return {
    docWidth: safeW,
    docHeight: safeH,
    bounds: { x: 0, y: 0, width: safeW, height: safeH },
    alpha: new Uint8Array(0),
    isFullCanvasSolid: true,
  };
}

export function createCompactSelectionMask(
  docWidth: number,
  docHeight: number,
  bounds: SelectionBounds | null,
  alpha: Uint8Array,
  isFullCanvasSolid = false
): CompactSelectionMask {
  if (isFullCanvasSolid) {
    return createFullCanvasCompactSelectionMask(docWidth, docHeight);
  }
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  return {
    docWidth,
    docHeight,
    bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    alpha,
    isFullCanvasSolid: false,
  };
}

export function isFullCanvasSolidCompactMask(
  mask: CompactSelectionMask | null | undefined
): boolean {
  if (!mask) return false;
  if (mask.isFullCanvasSolid) return true;
  const b = mask.bounds;
  if (!b || b.x !== 0 || b.y !== 0 || b.width !== mask.docWidth || b.height !== mask.docHeight) {
    return false;
  }
  if (mask.alpha.length < b.width * b.height) return false;
  for (let i = 0; i < mask.alpha.length; i += 1) {
    if (mask.alpha[i] !== 255) return false;
  }
  return true;
}

export function sampleCompactSelectionAlpha(
  mask: CompactSelectionMask,
  x: number,
  y: number
): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || ix >= mask.docWidth || iy < 0 || iy >= mask.docHeight) {
    return 0;
  }
  if (mask.isFullCanvasSolid) {
    return 255;
  }
  const b = mask.bounds;
  if (!b) return 0;
  const lx = ix - b.x;
  const ly = iy - b.y;
  if (lx < 0 || lx >= b.width || ly < 0 || ly >= b.height) {
    return 0;
  }
  return mask.alpha[ly * b.width + lx] ?? 0;
}

export function getCompactSelectionMaskFromImageData(
  mask: ImageData | null | undefined
): CompactSelectionMask | null {
  if (!mask) return null;
  const candidate = mask as Partial<LazySelectionImageDataInternal>;
  return candidate[COMPACT_MASK_SYMBOL] ?? null;
}

export function hasMaterializedSelectionImageData(mask: ImageData | null | undefined): boolean {
  if (!mask) return false;
  const candidate = mask as Partial<LazySelectionImageDataInternal>;
  if (typeof candidate[LAZY_MATERIALIZED_SYMBOL] === 'function') {
    return candidate[LAZY_MATERIALIZED_SYMBOL]();
  }
  return true;
}

function materializeCompactMaskRgba(compact: CompactSelectionMask): Uint8ClampedArray {
  const { docWidth, docHeight, bounds, alpha, isFullCanvasSolid } = compact;
  const data = new Uint8ClampedArray(docWidth * docHeight * 4);
  if (isFullCanvasSolid) {
    if (IS_LITTLE_ENDIAN) {
      new Uint32Array(data.buffer).fill(0xffffffff);
    } else {
      data.fill(255);
    }
    return data;
  }
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return data;
  }

  const startX = Math.max(0, bounds.x);
  const startY = Math.max(0, bounds.y);
  const endX = Math.min(docWidth, bounds.x + bounds.width);
  const endY = Math.min(docHeight, bounds.y + bounds.height);
  const bw = bounds.width;

  if (IS_LITTLE_ENDIAN) {
    const out32 = new Uint32Array(data.buffer);
    for (let y = startY; y < endY; y += 1) {
      const dstRow = y * docWidth;
      const srcRow = (y - bounds.y) * bw - bounds.x;
      for (let x = startX; x < endX; x += 1) {
        const a = alpha[srcRow + x]!;
        if (a !== 0) {
          out32[dstRow + x] = 0x00ffffff | (a << 24);
        }
      }
    }
    return data;
  }

  for (let y = startY; y < endY; y += 1) {
    const dstRow = y * docWidth;
    const srcRow = (y - bounds.y) * bw - bounds.x;
    for (let x = startX; x < endX; x += 1) {
      const a = alpha[srcRow + x] ?? 0;
      if (a === 0) continue;
      const dst = (dstRow + x) * 4;
      data[dst] = 255;
      data[dst + 1] = 255;
      data[dst + 2] = 255;
      data[dst + 3] = a;
    }
  }
  return data;
}

/**
 * Wraps a CompactSelectionMask in an ImageData-compatible object whose `.data`
 * property is allocated and expanded lazily on first access.
 *
 * IMPORTANT: Never attach a getter at Zustand top-level state; storing this
 * wrapper object as the value of `state.selectionMask` ensures `Object.assign`
 * inside Zustand `set()` copies the object reference without invoking `.data`.
 */
export function createLazySelectionImageData(compact: CompactSelectionMask): ImageData {
  let materialized: Uint8ClampedArray | null = null;
  const lazyObj = {
    width: compact.docWidth,
    height: compact.docHeight,
    colorSpace: 'srgb' as PredefinedColorSpace,
    get data(): Uint8ClampedArray {
      if (!materialized) {
        materialized = materializeCompactMaskRgba(compact);
      }
      return materialized;
    },
  };
  Object.defineProperty(lazyObj, COMPACT_MASK_SYMBOL, {
    value: compact,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.defineProperty(lazyObj, LAZY_MATERIALIZED_SYMBOL, {
    value: () => materialized !== null,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return lazyObj as unknown as ImageData;
}

/**
 * Converts a lazy or plain ImageData-like selection mask into a native browser
 * ImageData instance safe to pass to CanvasRenderingContext2D.putImageData.
 */
export function toNativeImageData(mask: ImageData): ImageData {
  if (typeof ImageData !== 'undefined' && mask instanceof ImageData) {
    return mask;
  }
  const rgba = mask.data;
  const clamped =
    rgba.buffer instanceof ArrayBuffer && rgba instanceof Uint8ClampedArray
      ? rgba
      : new Uint8ClampedArray(rgba);
  return new ImageData(clamped as Uint8ClampedArray<ArrayBuffer>, mask.width, mask.height);
}

export function buildCompactSelectionMaskFromAlphaPlane(
  alpha: Uint8Array,
  docWidth: number,
  docHeight: number,
  bounds: SelectionBounds | null | undefined
): CompactSelectionMask {
  const rect = selectionBoundsToUploadRect(bounds, docWidth, docHeight);
  if (!rect) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  const bw = rect.right - rect.left;
  const bh = rect.bottom - rect.top;
  const compactAlpha = new Uint8Array(bw * bh);
  let allSolid = bw === docWidth && bh === docHeight;

  for (let y = 0; y < bh; y += 1) {
    const srcStart = (rect.top + y) * docWidth + rect.left;
    const dstStart = y * bw;
    compactAlpha.set(alpha.subarray(srcStart, srcStart + bw), dstStart);
    if (allSolid) {
      for (let x = 0; x < bw; x += 1) {
        if (compactAlpha[dstStart + x] !== 255) {
          allSolid = false;
          break;
        }
      }
    }
  }

  if (allSolid) {
    return createFullCanvasCompactSelectionMask(docWidth, docHeight);
  }
  return createCompactSelectionMask(
    docWidth,
    docHeight,
    { x: rect.left, y: rect.top, width: bw, height: bh },
    compactAlpha
  );
}

export function buildCompactSelectionMaskFromImageData(
  mask: ImageData,
  hintBounds?: SelectionBounds | null
): CompactSelectionMask {
  const embedded = getCompactSelectionMaskFromImageData(mask);
  if (embedded) {
    return embedded;
  }

  const docWidth = mask.width;
  const docHeight = mask.height;
  const scanRect = hintBounds
    ? selectionBoundsToUploadRect(hintBounds, docWidth, docHeight)
    : { left: 0, top: 0, right: docWidth, bottom: docHeight };
  if (!scanRect) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }

  const src = mask.data;
  let minX = docWidth;
  let minY = docHeight;
  let maxX = -1;
  let maxY = -1;
  let allSolidInDoc =
    scanRect.left === 0 &&
    scanRect.top === 0 &&
    scanRect.right === docWidth &&
    scanRect.bottom === docHeight;

  for (let y = scanRect.top; y < scanRect.bottom; y += 1) {
    const rowBase = y * docWidth;
    for (let x = scanRect.left; x < scanRect.right; x += 1) {
      const a = src[(rowBase + x) * 4 + 3] ?? 0;
      if (a !== 255) allSolidInDoc = false;
      if (a === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }
  if (allSolidInDoc) {
    return createFullCanvasCompactSelectionMask(docWidth, docHeight);
  }

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const alpha = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y += 1) {
    const srcRow = (minY + y) * docWidth;
    const dstRow = y * bw;
    for (let x = 0; x < bw; x += 1) {
      alpha[dstRow + x] = src[(srcRow + minX + x) * 4 + 3] ?? 0;
    }
  }

  return createCompactSelectionMask(
    docWidth,
    docHeight,
    { x: minX, y: minY, width: bw, height: bh },
    alpha
  );
}

export function buildSelectionGpuR8FromCompactMask(
  compact: CompactSelectionMask | null | undefined
): SelectionGpuR8Upload | null {
  if (!compact || !compact.bounds || compact.isFullCanvasSolid) {
    return null;
  }
  const rect = selectionBoundsToUploadRect(compact.bounds, compact.docWidth, compact.docHeight);
  if (!rect) return null;
  const uploadWidth = rect.right - rect.left;
  const uploadHeight = rect.bottom - rect.top;
  const bytesPerRow = alignSelectionR8BytesPerRow(uploadWidth);
  const data = new Uint8Array(bytesPerRow * uploadHeight);
  const srcWidth = compact.bounds.width;

  for (let y = 0; y < uploadHeight; y += 1) {
    const srcStart = (rect.top + y - compact.bounds.y) * srcWidth + (rect.left - compact.bounds.x);
    data.set(compact.alpha.subarray(srcStart, srcStart + uploadWidth), y * bytesPerRow);
  }

  return {
    width: compact.docWidth,
    height: compact.docHeight,
    bounds: rect,
    bytesPerRow,
    data,
  };
}

export function translateCompactSelectionMask(
  source: CompactSelectionMask,
  dx: number,
  dy: number,
  docWidth = source.docWidth,
  docHeight = source.docHeight
): CompactSelectionMask {
  const offsetX = Math.round(dx);
  const offsetY = Math.round(dy);

  if (source.isFullCanvasSolid) {
    const left = Math.max(0, offsetX);
    const top = Math.max(0, offsetY);
    const right = Math.min(docWidth, source.docWidth + offsetX);
    const bottom = Math.min(docHeight, source.docHeight + offsetY);
    const w = right - left;
    const h = bottom - top;
    if (w <= 0 || h <= 0) {
      return createEmptyCompactSelectionMask(docWidth, docHeight);
    }
    if (left === 0 && top === 0 && w === docWidth && h === docHeight) {
      return createFullCanvasCompactSelectionMask(docWidth, docHeight);
    }
    const alpha = new Uint8Array(w * h);
    alpha.fill(255);
    return createCompactSelectionMask(
      docWidth,
      docHeight,
      { x: left, y: top, width: w, height: h },
      alpha
    );
  }

  const sb = source.bounds;
  if (!sb || sb.width <= 0 || sb.height <= 0) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }

  const dstLeft = Math.max(0, sb.x + offsetX);
  const dstTop = Math.max(0, sb.y + offsetY);
  const dstRight = Math.min(docWidth, sb.x + sb.width + offsetX);
  const dstBottom = Math.min(docHeight, sb.y + sb.height + offsetY);
  const clipW = dstRight - dstLeft;
  const clipH = dstBottom - dstTop;
  if (clipW <= 0 || clipH <= 0) {
    return createEmptyCompactSelectionMask(docWidth, docHeight);
  }

  // Fast path: shifted bounds stay completely inside document -> zero re-scan!
  if (clipW === sb.width && clipH === sb.height) {
    return createCompactSelectionMask(
      docWidth,
      docHeight,
      { x: dstLeft, y: dstTop, width: sb.width, height: sb.height },
      new Uint8Array(source.alpha)
    );
  }

  const srcStartX = dstLeft - offsetX - sb.x;
  const srcStartY = dstTop - offsetY - sb.y;
  let minX = clipW;
  let minY = clipH;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < clipH; y += 1) {
    const srcRow = (srcStartY + y) * sb.width + srcStartX;
    for (let x = 0; x < clipW; x += 1) {
      if ((source.alpha[srcRow + x] ?? 0) === 0) continue;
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
  const outAlpha = new Uint8Array(outW * outH);
  for (let y = 0; y < outH; y += 1) {
    const srcRow = (srcStartY + minY + y) * sb.width + (srcStartX + minX);
    outAlpha.set(source.alpha.subarray(srcRow, srcRow + outW), y * outW);
  }

  return createCompactSelectionMask(
    docWidth,
    docHeight,
    { x: dstLeft + minX, y: dstTop + minY, width: outW, height: outH },
    outAlpha
  );
}

export function invertCompactSelectionMask(
  source: CompactSelectionMask,
  docWidth: number,
  docHeight: number
): CompactSelectionMask {
  const safeW = Math.max(1, Math.floor(docWidth));
  const safeH = Math.max(1, Math.floor(docHeight));
  if (source.isFullCanvasSolid) {
    return createEmptyCompactSelectionMask(safeW, safeH);
  }
  if (!source.bounds) {
    return createFullCanvasCompactSelectionMask(safeW, safeH);
  }

  const alpha = new Uint8Array(safeW * safeH);
  alpha.fill(255);
  const sb = source.bounds;
  const startX = Math.max(0, sb.x);
  const startY = Math.max(0, sb.y);
  const endX = Math.min(safeW, sb.x + sb.width);
  const endY = Math.min(safeH, sb.y + sb.height);
  for (let y = startY; y < endY; y += 1) {
    const dstRow = y * safeW;
    const srcRow = (y - sb.y) * sb.width - sb.x;
    for (let x = startX; x < endX; x += 1) {
      alpha[dstRow + x] = 255 - (source.alpha[srcRow + x] ?? 0);
    }
  }

  // Tighten bounds if inversion cleared border rows/cols (e.g., full-edge selection).
  let minX = safeW;
  let minY = safeH;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < safeH; y += 1) {
    const row = y * safeW;
    for (let x = 0; x < safeW; x += 1) {
      if (alpha[row + x] === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    return createEmptyCompactSelectionMask(safeW, safeH);
  }
  if (minX === 0 && minY === 0 && maxX === safeW - 1 && maxY === safeH - 1) {
    return createCompactSelectionMask(
      safeW,
      safeH,
      { x: 0, y: 0, width: safeW, height: safeH },
      alpha
    );
  }

  const outW = maxX - minX + 1;
  const outH = maxY - minY + 1;
  const cropped = new Uint8Array(outW * outH);
  for (let y = 0; y < outH; y += 1) {
    const srcStart = (minY + y) * safeW + minX;
    cropped.set(alpha.subarray(srcStart, srcStart + outW), y * outW);
  }
  return createCompactSelectionMask(
    safeW,
    safeH,
    { x: minX, y: minY, width: outW, height: outH },
    cropped
  );
}

export function packCompactSelectionMaskForTransfer(
  mask: CompactSelectionMask,
  options?: { clone?: boolean }
): CompactSelectionMaskTransferPayload {
  const mustClone = options?.clone === true;
  const buffer =
    !mustClone &&
    mask.alpha.byteOffset === 0 &&
    mask.alpha.byteLength === mask.alpha.buffer.byteLength
      ? (mask.alpha.buffer as ArrayBuffer)
      : (mask.alpha.slice().buffer as ArrayBuffer);
  return {
    docWidth: mask.docWidth,
    docHeight: mask.docHeight,
    bounds: mask.bounds ? { ...mask.bounds } : null,
    buffer,
    isFullCanvasSolid: mask.isFullCanvasSolid === true,
  };
}

export function unpackCompactSelectionMaskFromTransfer(
  payload: CompactSelectionMaskTransferPayload
): CompactSelectionMask {
  if (payload.isFullCanvasSolid) {
    return createFullCanvasCompactSelectionMask(payload.docWidth, payload.docHeight);
  }
  return createCompactSelectionMask(
    payload.docWidth,
    payload.docHeight,
    payload.bounds,
    new Uint8Array(payload.buffer),
    false
  );
}

export function translateSelectionMaskState(args: {
  sourceMask: ImageData;
  dx: number;
  dy: number;
  docWidth: number;
  docHeight: number;
  fallbackTranslate: (
    sourceMask: ImageData,
    dx: number,
    dy: number,
    width: number,
    height: number
  ) => ImageData;
  fallbackBounds: (mask: ImageData) => SelectionBounds | null;
}): {
  selectionMask: ImageData | null;
  compactSelectionMask: CompactSelectionMask | null;
  gpuMaskR8: SelectionGpuR8Upload | null;
  bounds: SelectionBounds | null;
} {
  const { sourceMask, dx, dy, docWidth, docHeight, fallbackTranslate, fallbackBounds } = args;
  const sourceCompact = getCompactSelectionMaskFromImageData(sourceMask);
  if (sourceCompact) {
    const moved = translateCompactSelectionMask(sourceCompact, dx, dy, docWidth, docHeight);
    if (!moved.bounds) {
      return {
        selectionMask: null,
        compactSelectionMask: null,
        gpuMaskR8: null,
        bounds: null,
      };
    }
    return {
      selectionMask: createLazySelectionImageData(moved),
      compactSelectionMask: moved,
      gpuMaskR8: buildSelectionGpuR8FromCompactMask(moved),
      bounds: moved.bounds,
    };
  }
  const translated = fallbackTranslate(sourceMask, dx, dy, docWidth, docHeight);
  const bounds = fallbackBounds(translated);
  return {
    selectionMask: bounds ? translated : null,
    compactSelectionMask: null,
    gpuMaskR8: null,
    bounds,
  };
}

export function scanCompactAlpha(mask: CompactSelectionMask, threshold = 0) {
  const { bounds, alpha } = mask;
  if (!bounds || threshold >= 255) return { bounds: null, count: 0 };
  if (mask.isFullCanvasSolid) return { bounds, count: bounds.width * bounds.height };
  let x0 = bounds.width,
    y0 = bounds.height,
    x1 = -1,
    y1 = -1,
    count = 0;
  for (let y = 0; y < bounds.height; y++) {
    for (let x = 0; x < bounds.width; x++) {
      if ((alpha[y * bounds.width + x] ?? 0) <= threshold) continue;
      count++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return {
    count,
    bounds: count
      ? { x: bounds.x + x0, y: bounds.y + y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }
      : null,
  };
}

export function trimCompactAlpha(
  mask: CompactSelectionMask,
  threshold?: number
): CompactSelectionMask {
  const { docWidth, docHeight, bounds, alpha } = mask;
  const tight = scanCompactAlpha(mask, threshold).bounds;
  if (!tight || !bounds) return createEmptyCompactSelectionMask(docWidth, docHeight);
  if (mask.isFullCanvasSolid) return mask;
  if (threshold === undefined && tight.width === bounds.width && tight.height === bounds.height)
    return mask;
  const plane = new Uint8Array(tight.width * tight.height);
  for (let y = 0; y < tight.height; y++) {
    const start = (tight.y - bounds.y + y) * bounds.width + tight.x - bounds.x;
    plane.set(alpha.subarray(start, start + tight.width), y * tight.width);
  }
  if (threshold !== undefined)
    for (let i = 0; i < plane.length; i++) plane[i] = plane[i]! > threshold ? 255 : 0;
  return createCompactSelectionMask(docWidth, docHeight, tight, plane);
}
