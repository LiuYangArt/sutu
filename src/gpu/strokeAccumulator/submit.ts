import type { Rect } from '@/utils/strokeBuffer';
import type { GPUBrushTexture } from '@/gpu/resources/TextureAtlas';
import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';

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
  dispatchBatch: (encoder: GPUCommandEncoder, dabs: T[]) => boolean;
  copyDestToSource: (encoder: GPUCommandEncoder, dabs: T[]) => number;
  onDispatchFailed: () => void;
  submit: (encoder: GPUCommandEncoder) => void;
}): { didFlush: boolean; dispatchCount: number; copiedPixels: number } {
  let didFlush = false;
  let dispatchCount = 0;
  let copiedPixels = 0;
  for (let start = 0; start < args.allDabs.length; start += args.maxDabsPerDispatch) {
    const dabs = args.allDabs.slice(start, start + args.maxDabsPerDispatch);
    const encoder = args.createEncoder();

    if (!args.dispatchBatch(encoder, dabs)) {
      args.onDispatchFailed();
      return { didFlush: false, dispatchCount, copiedPixels };
    }

    copiedPixels += args.copyDestToSource(encoder, dabs);
    args.submit(encoder);
    dispatchCount += 1;
    didFlush = true;
  }

  return { didFlush, dispatchCount, copiedPixels };
}

export interface PrimaryFlushFinalizeHost {
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  primaryScratch: SparseScratchPlane;
  setDualPostPending: (pending: boolean) => void;
  lastPrimaryBatchRect: Rect | null;
  postProcessRect: Rect | null;
  shouldUseStrokeLevelPatternPass: () => boolean;
  applyWetEdgeToDisplay: (
    encoder: GPUCommandEncoder,
    inputPlane: SparseScratchPlane,
    context: 'primary' | 'primary-texture',
    hardness: number,
    logicalRect?: Rect | null
  ) => void;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  submitStrokeLevelPostProcess: (args: {
    runPostProcessPass: boolean;
    wetEdgeActive: boolean;
    context: 'primary' | 'primary-texture';
    wetEdgeHardness: number;
    postEncoderLabel: string;
    submitLabel: string;
    brushTexture?: GPUBrushTexture | null;
    logicalRect?: Rect | null;
  }) => boolean;
  requestPreviewUpdate: (rect: Rect | null) => void;
  addPendingPreviewRect: (rect: Rect | null) => void;
}

export interface PrimaryFlushFinalizeSource {
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  primaryScratch: SparseScratchPlane;
  setDualPostPending: (pending: boolean) => void;
  lastPrimaryBatchRect: Rect | null;
  postProcessRect?: Rect | null;
  shouldUseStrokeLevelPatternPass: () => boolean;
  applyWetEdgeToDisplay: PrimaryFlushFinalizeHost['applyWetEdgeToDisplay'];
  submitEncoder: PrimaryFlushFinalizeHost['submitEncoder'];
  submitStrokeLevelPostProcess: PrimaryFlushFinalizeHost['submitStrokeLevelPostProcess'];
  requestPreviewUpdate: PrimaryFlushFinalizeHost['requestPreviewUpdate'];
  addPendingPreviewRect: PrimaryFlushFinalizeHost['addPendingPreviewRect'];
}

export function createPrimaryFlushFinalizeHost(
  source: PrimaryFlushFinalizeSource | Record<string, unknown>
): PrimaryFlushFinalizeHost {
  const typedSource = source as PrimaryFlushFinalizeSource;
  return {
    wetEdgeEnabled: typedSource.wetEdgeEnabled,
    wetEdgeStrength: typedSource.wetEdgeStrength,
    primaryScratch: typedSource.primaryScratch,
    setDualPostPending: typedSource.setDualPostPending,
    lastPrimaryBatchRect: typedSource.lastPrimaryBatchRect,
    postProcessRect: typedSource.postProcessRect ?? typedSource.lastPrimaryBatchRect,
    shouldUseStrokeLevelPatternPass: typedSource.shouldUseStrokeLevelPatternPass,
    applyWetEdgeToDisplay: typedSource.applyWetEdgeToDisplay,
    submitEncoder: typedSource.submitEncoder,
    submitStrokeLevelPostProcess: typedSource.submitStrokeLevelPostProcess,
    requestPreviewUpdate: typedSource.requestPreviewUpdate,
    addPendingPreviewRect: typedSource.addPendingPreviewRect,
  };
}

export function finalizePrimaryFlush(
  host: PrimaryFlushFinalizeHost,
  args: {
    deferPost: boolean;
    encoder: GPUCommandEncoder;
    dabsLength: number;
    context: 'primary' | 'primary-texture';
    wetEdgeHardness: number;
    submitLabel: string;
    postEncoderLabel: string;
    brushTexture?: GPUBrushTexture | null;
  }
): boolean {
  let runPostProcessPass = false;
  let wetEdgeActive = false;
  if (!args.deferPost) {
    wetEdgeActive = host.wetEdgeEnabled && host.wetEdgeStrength > 0.01;
    runPostProcessPass = host.shouldUseStrokeLevelPatternPass();

    if (!runPostProcessPass && wetEdgeActive) {
      host.applyWetEdgeToDisplay(
        args.encoder,
        host.primaryScratch,
        args.context,
        args.wetEdgeHardness,
        host.postProcessRect
      );
    }
  } else {
    host.setDualPostPending(true);
  }

  host.submitEncoder(args.encoder, args.submitLabel);
  if (
    !args.deferPost &&
    !host.submitStrokeLevelPostProcess({
      runPostProcessPass,
      wetEdgeActive,
      context: args.context,
      wetEdgeHardness: args.wetEdgeHardness,
      postEncoderLabel: args.postEncoderLabel,
      submitLabel: args.postEncoderLabel,
      brushTexture: args.brushTexture ?? null,
      logicalRect: host.postProcessRect,
    })
  ) {
    return false;
  }

  if (!args.deferPost) {
    host.requestPreviewUpdate(host.lastPrimaryBatchRect);
  } else {
    host.addPendingPreviewRect(host.lastPrimaryBatchRect);
  }
  return true;
}
