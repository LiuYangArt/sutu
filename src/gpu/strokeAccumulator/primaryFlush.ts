import { rectFromBbox, computeTextureDabsBoundingBox } from './utils';
import {
  computeSkysphereProjectiveBoundingBox,
  computeSkysphereProjectiveTextureBoundingBox,
} from '../skysphereProjectiveBounds';
import {
  createPrimaryFlushFinalizeHost,
  finalizePrimaryFlush,
  resolveCopyRectFromDirtyRect,
  resolvePaddedCopyRectFromDirtyRect,
} from './submit';

import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';

interface PrimaryFlushHost {
  instanceBuffer: {
    count: number;
    getDabsData: () => ArrayLike<unknown> & { length: number };
    getBoundingBox: () => { x: number; y: number; width: number; height: number };
    flush: () => void;
  };
  textureInstanceBuffer: {
    count: number;
    getDabsData: () => ArrayLike<unknown> & { length: number };
    flush: () => void;
    clear: () => void;
  };
  textureAtlas: {
    getCurrentTexture: () => {
      texture: GPUTexture;
      view: GPUTextureView;
      sampler: GPUSampler;
      width: number;
      height: number;
    } | null;
  };
  cpuTimer: {
    start: () => void;
    stop: () => number;
  };
  currentRenderScale: number;
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: SkysphereStrokeProjectionContext | null;
  lastPrimaryBatchRect: { left: number; top: number; right: number; bottom: number } | null;
  lastPrimaryBatchLabel: string | null;
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  width: number;
  height: number;
  dirtyRect: { left: number; top: number; right: number; bottom: number };
  pingPongBuffer: {
    source: GPUTexture;
    dest: GPUTexture;
    textureWidth: number;
    textureHeight: number;
    copyRect: (
      encoder: GPUCommandEncoder,
      left: number,
      top: number,
      width: number,
      height: number
    ) => void;
    swap: () => void;
  };
  computeBrushPipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      dabs: ArrayLike<unknown>,
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
    dispatchProjective: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      dabs: ArrayLike<unknown>,
      projectionContext: SkysphereStrokeProjectionContext,
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
  };
  computeTextureBrushPipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      brushTexture: {
        texture: GPUTexture;
        view: GPUTextureView;
        sampler: GPUSampler;
        width: number;
        height: number;
      },
      dabs: ArrayLike<unknown>,
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
    dispatchProjective: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      brushTexture: {
        texture: GPUTexture;
        view: GPUTextureView;
        sampler: GPUSampler;
        width: number;
        height: number;
      },
      dabs: ArrayLike<unknown>,
      projectionContext: SkysphereStrokeProjectionContext,
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
  };
  patternCache: {
    getTexture: () => GPUTexture | null;
  };
  currentPatternSettings: unknown;
  noiseTexture: GPUTexture;
  currentNoiseEnabled: boolean;
  currentNoiseSize: number;
  currentNoiseSizeJitter: number;
  currentNoiseDensityJitter: number;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  wetEdgeHardness: number;
  dualPostPending: boolean;
  profiler: {
    resolveTimestamps: (encoder: GPUCommandEncoder) => Promise<unknown>;
    recordFrame: (args: { dabCount: number; cpuTimeMs: number }) => void;
  };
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
    brushTexture?: unknown;
  }) => boolean;
  requestPreviewUpdate: (
    rect: { left: number; top: number; right: number; bottom: number } | null
  ) => void;
  addPendingPreviewRect: (
    rect: { left: number; top: number; right: number; bottom: number } | null
  ) => void;
  requestCpuFallback: (reason: string) => void;
}

function createPrimaryFlushFinalizeCallbacks(host: PrimaryFlushHost): {
  applyWetEdgeToDisplay: PrimaryFlushHost['applyWetEdgeToDisplay'];
  submitEncoder: PrimaryFlushHost['submitEncoder'];
  submitStrokeLevelPostProcess: PrimaryFlushHost['submitStrokeLevelPostProcess'];
  requestPreviewUpdate: PrimaryFlushHost['requestPreviewUpdate'];
  addPendingPreviewRect: PrimaryFlushHost['addPendingPreviewRect'];
} {
  return {
    applyWetEdgeToDisplay: (encoder, inputTexture, context, hardness) =>
      host.applyWetEdgeToDisplay(encoder, inputTexture, context, hardness),
    submitEncoder: (encoder, label) => host.submitEncoder(encoder, label),
    submitStrokeLevelPostProcess: (args) => host.submitStrokeLevelPostProcess(args),
    requestPreviewUpdate: (rect) => host.requestPreviewUpdate(rect),
    addPendingPreviewRect: (rect) => host.addPendingPreviewRect(rect),
  };
}

export function flushStrokeAccumulatorPrimaryBatch(
  hostInput: unknown,
  deferPost: boolean
): boolean {
  const host = hostInput as PrimaryFlushHost;
  if (host.instanceBuffer.count === 0) {
    return false;
  }

  host.cpuTimer.start();
  const dabs = host.instanceBuffer.getDabsData();
  const dispatchProjective =
    host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
  const bbox = dispatchProjective
    ? computeSkysphereProjectiveBoundingBox(
        dabs as Parameters<typeof computeSkysphereProjectiveBoundingBox>[0],
        host.currentSkysphereProjection!,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight,
        host.currentRenderScale
      )
    : host.instanceBuffer.getBoundingBox();
  host.lastPrimaryBatchRect = rectFromBbox(bbox, host.currentRenderScale);
  host.lastPrimaryBatchLabel = 'primary-batch';
  host.instanceBuffer.flush();

  const encoder = host.device.createCommandEncoder({
    label: 'Brush Batch Encoder',
  });
  const copyRect = resolvePaddedCopyRectFromDirtyRect({
    dirtyRect: host.dirtyRect,
    width: host.width,
    height: host.height,
    pad: 4,
  });
  if (copyRect) {
    host.pingPongBuffer.copyRect(
      encoder,
      copyRect.left,
      copyRect.top,
      copyRect.width,
      copyRect.height
    );
  }

  const success = dispatchProjective
    ? host.computeBrushPipeline.dispatchProjective(
        encoder,
        host.pingPongBuffer.source,
        host.pingPongBuffer.dest,
        dabs,
        host.currentSkysphereProjection!,
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      )
    : host.computeBrushPipeline.dispatch(
        encoder,
        host.pingPongBuffer.source,
        host.pingPongBuffer.dest,
        dabs,
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      );
  if (!success) {
    console.warn('[GPUStrokeAccumulator] Compute shader failed, requesting CPU fallback');
    host.requestCpuFallback('GPU compute unavailable (primary)');
    return false;
  }

  host.pingPongBuffer.swap();
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      pingPongBuffer: host.pingPongBuffer,
      setDualPostPending: (pending) => {
        host.dualPostPending = pending;
      },
      profiler: host.profiler,
      cpuTimer: host.cpuTimer,
      lastPrimaryBatchRect: host.lastPrimaryBatchRect,
      shouldUseStrokeLevelPatternPass: host.shouldUseStrokeLevelPatternPass,
      ...createPrimaryFlushFinalizeCallbacks(host),
    }),
    {
      deferPost,
      encoder,
      dabsLength: dabs.length,
      context: 'primary',
      wetEdgeHardness: host.wetEdgeHardness,
      submitLabel: 'Brush Batch Encoder',
      postEncoderLabel: 'Brush Batch Post Encoder',
    }
  );
}

export function flushStrokeAccumulatorTextureBatch(
  hostInput: unknown,
  deferPost: boolean
): boolean {
  const host = hostInput as PrimaryFlushHost;
  if (host.textureInstanceBuffer.count === 0) {
    return false;
  }

  const currentTexture = host.textureAtlas.getCurrentTexture();
  if (!currentTexture) {
    console.warn('[GPUStrokeAccumulator] No texture available for texture brush');
    host.textureInstanceBuffer.clear();
    return false;
  }

  host.cpuTimer.start();
  const dabs = host.textureInstanceBuffer.getDabsData();
  const dispatchProjective =
    host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
  const textureBbox = dispatchProjective
    ? computeSkysphereProjectiveTextureBoundingBox(
        dabs as Parameters<typeof computeSkysphereProjectiveTextureBoundingBox>[0],
        host.currentSkysphereProjection!,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight,
        host.currentRenderScale
      )
    : computeTextureDabsBoundingBox(
        dabs as Parameters<typeof computeTextureDabsBoundingBox>[0],
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight
      );
  host.lastPrimaryBatchRect = rectFromBbox(textureBbox, host.currentRenderScale);
  host.lastPrimaryBatchLabel = 'primary-texture-batch';
  host.textureInstanceBuffer.flush();

  const encoder = host.device.createCommandEncoder({
    label: 'Texture Brush Batch Encoder',
  });

  const copyRect = resolveCopyRectFromDirtyRect(host.dirtyRect);
  if (copyRect) {
    host.pingPongBuffer.copyRect(
      encoder,
      copyRect.left,
      copyRect.top,
      copyRect.width,
      copyRect.height
    );
  }

  const success = dispatchProjective
    ? host.computeTextureBrushPipeline.dispatchProjective(
        encoder,
        host.pingPongBuffer.source,
        host.pingPongBuffer.dest,
        currentTexture,
        dabs,
        host.currentSkysphereProjection!,
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      )
    : host.computeTextureBrushPipeline.dispatch(
        encoder,
        host.pingPongBuffer.source,
        host.pingPongBuffer.dest,
        currentTexture,
        dabs,
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      );
  if (!success) {
    console.warn('[GPUStrokeAccumulator] Texture compute shader failed, requesting CPU fallback');
    host.requestCpuFallback('GPU compute unavailable (texture)');
    return false;
  }

  host.pingPongBuffer.swap();
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      pingPongBuffer: host.pingPongBuffer,
      setDualPostPending: (pending) => {
        host.dualPostPending = pending;
      },
      profiler: host.profiler,
      cpuTimer: host.cpuTimer,
      lastPrimaryBatchRect: host.lastPrimaryBatchRect,
      shouldUseStrokeLevelPatternPass: host.shouldUseStrokeLevelPatternPass,
      ...createPrimaryFlushFinalizeCallbacks(host),
    }),
    {
      deferPost,
      encoder,
      dabsLength: dabs.length,
      context: 'primary-texture',
      wetEdgeHardness: 0.0,
      submitLabel: 'Texture Brush Batch Encoder',
      postEncoderLabel: 'Texture Brush Batch Post Encoder',
      brushTexture: currentTexture,
    }
  );
}
