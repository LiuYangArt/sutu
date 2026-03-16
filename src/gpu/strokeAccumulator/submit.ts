import type { Rect } from '@/utils/strokeBuffer';
import type { GPUBrushTexture } from '@/gpu/resources/TextureAtlas';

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

export interface PrimaryFlushFinalizeHost {
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  pingPongBuffer: { source: GPUTexture };
  setDualPostPending: (pending: boolean) => void;
  profiler: {
    resolveTimestamps: (encoder: GPUCommandEncoder) => Promise<unknown>;
    recordFrame: (args: { dabCount: number; cpuTimeMs: number }) => void;
  };
  cpuTimer: { stop: () => number };
  lastPrimaryBatchRect: Rect | null;
  shouldUseStrokeLevelPatternPass: () => boolean;
  applyWetEdgeToDisplay: (
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    context: 'primary' | 'primary-texture',
    hardness: number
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
  }) => boolean;
  requestPreviewUpdate: (rect: Rect | null) => void;
  addPendingPreviewRect: (rect: Rect | null) => void;
}

export interface PrimaryFlushFinalizeSource {
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  pingPongBuffer: { source: GPUTexture };
  setDualPostPending: (pending: boolean) => void;
  profiler: PrimaryFlushFinalizeHost['profiler'];
  cpuTimer: PrimaryFlushFinalizeHost['cpuTimer'];
  lastPrimaryBatchRect: Rect | null;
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
    pingPongBuffer: typedSource.pingPongBuffer,
    setDualPostPending: typedSource.setDualPostPending,
    profiler: typedSource.profiler,
    cpuTimer: typedSource.cpuTimer,
    lastPrimaryBatchRect: typedSource.lastPrimaryBatchRect,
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
        host.pingPongBuffer.source,
        args.context,
        args.wetEdgeHardness
      );
    }
  } else {
    host.setDualPostPending(true);
  }

  void host.profiler.resolveTimestamps(args.encoder);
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
    })
  ) {
    return false;
  }

  const cpuTime = host.cpuTimer.stop();
  host.profiler.recordFrame({
    dabCount: args.dabsLength,
    cpuTimeMs: cpuTime,
  });

  if (!args.deferPost) {
    host.requestPreviewUpdate(host.lastPrimaryBatchRect);
  } else {
    host.addPendingPreviewRect(host.lastPrimaryBatchRect);
  }
  return true;
}
