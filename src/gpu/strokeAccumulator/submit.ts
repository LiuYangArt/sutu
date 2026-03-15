import type { Rect } from '@/utils/strokeBuffer';

export interface CopyRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function resolvePaddedCopyRectFromDirtyRect(args: {
  dirtyRect: Rect;
  width: number;
  height: number;
  pad?: number;
}): CopyRect | null {
  const pad = args.pad ?? 4;
  const left = Math.floor(Math.max(0, args.dirtyRect.left - pad));
  const top = Math.floor(Math.max(0, args.dirtyRect.top - pad));
  const right = Math.ceil(Math.min(args.width, args.dirtyRect.right + pad));
  const bottom = Math.ceil(Math.min(args.height, args.dirtyRect.bottom + pad));
  const copyWidth = right - left;
  const copyHeight = bottom - top;
  if (copyWidth <= 0 || copyHeight <= 0) {
    return null;
  }
  return {
    left,
    top,
    width: copyWidth,
    height: copyHeight,
  };
}

export function resolveCopyRectFromDirtyRect(dirtyRect: Rect): CopyRect | null {
  const copyWidth = dirtyRect.right - dirtyRect.left;
  const copyHeight = dirtyRect.bottom - dirtyRect.top;
  if (copyWidth <= 0 || copyHeight <= 0) {
    return null;
  }
  return {
    left: dirtyRect.left,
    top: dirtyRect.top,
    width: copyWidth,
    height: copyHeight,
  };
}

export function computeSecondaryDispatchMetrics(args: {
  dabCount: number;
  maxDabsPerDispatch: number;
  textureWidth: number;
  textureHeight: number;
}): {
  dispatchCount: number;
  copiedPixels: number;
} {
  const dispatchCount = Math.ceil(args.dabCount / args.maxDabsPerDispatch);
  return {
    dispatchCount,
    copiedPixels: dispatchCount * args.textureWidth * args.textureHeight,
  };
}

export function shouldLogSecondaryUploadDebug(args: {
  dabCount: number;
  estimatedUploadBytes: number;
}): boolean {
  return args.estimatedUploadBytes > 64 * 1024 * 1024 || args.dabCount > 10_000;
}

export function dispatchSecondaryMaskBatches<T>(args: {
  allDabs: T[];
  maxDabsPerDispatch: number;
  createEncoder: () => GPUCommandEncoder;
  copySourceToDest: (encoder: GPUCommandEncoder) => void;
  dispatchBatch: (encoder: GPUCommandEncoder, dabs: T[]) => boolean;
  onDispatchFailed: () => void;
  swap: () => void;
  submit: (encoder: GPUCommandEncoder) => void;
}): boolean {
  let didFlush = false;
  for (let start = 0; start < args.allDabs.length; start += args.maxDabsPerDispatch) {
    const dabs = args.allDabs.slice(start, start + args.maxDabsPerDispatch);
    const encoder = args.createEncoder();
    args.copySourceToDest(encoder);

    if (!args.dispatchBatch(encoder, dabs)) {
      args.onDispatchFailed();
      return false;
    }

    args.swap();
    args.submit(encoder);
    didFlush = true;
  }

  return didFlush;
}
