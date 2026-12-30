import { rectFromBbox } from './utils';
import {
  computeSkysphereProjectiveBoundingBox,
  computeSkysphereProjectiveTextureBoundingBox,
} from '../skysphereProjectiveBounds';
import {
  clampTexelBoundingBox,
  computeParametricBatchTexelBbox,
  computeTextureBatchTexelBbox,
  padAndClampLogicalRect,
  unionLogicalRects,
} from './batchWriteback';
import { createPrimaryFlushFinalizeHost, finalizePrimaryFlush } from './submit';

import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import type { Rect } from '@/utils/strokeBuffer';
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
  currentRenderScale: number;
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: SkysphereStrokeProjectionContext | null;
  lastPrimaryBatchRect: Rect | null;
  lastPrimaryBatchLabel: string | null;
  pendingDualBlendRect?: Rect | null;
  pendingDisplayUpdateRect?: Rect | null;
  fullPostProcessDirty?: boolean;
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  width: number;
  height: number;
  dirtyRect: Rect;
  pingPongBuffer: {
    source: GPUTexture;
    dest: GPUTexture;
    textureWidth: number;
    textureHeight: number;
    copyDestToSourceTexelRect?: (encoder: GPUCommandEncoder, bbox: BoundingBox) => number;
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
  shouldUseStrokeLevelPatternPass: () => boolean;
  applyWetEdgeToDisplay: (
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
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
    brushTexture?: unknown;
    logicalRect?: Rect | null;
  }) => boolean;
  requestPreviewUpdate: (rect: Rect | null) => void;
  addPendingPreviewRect: (rect: Rect | null) => void;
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
    applyWetEdgeToDisplay: (encoder, inputTexture, context, hardness, logicalRect) =>
      host.applyWetEdgeToDisplay(encoder, inputTexture, context, hardness, logicalRect),
    submitEncoder: (encoder, label) => host.submitEncoder(encoder, label),
    submitStrokeLevelPostProcess: (args) => host.submitStrokeLevelPostProcess(args),
    requestPreviewUpdate: (rect) => host.requestPreviewUpdate(rect),
    addPendingPreviewRect: (rect) => host.addPendingPreviewRect(rect),
  };
}

function resolveIncrementalPrimaryPostRect(host: PrimaryFlushHost, deferPost: boolean): Rect {
  if (!deferPost && host.fullPostProcessDirty) {
    host.fullPostProcessDirty = false;
    return host.dirtyRect;
  }
  const incremental = padAndClampLogicalRect({
    rect: host.lastPrimaryBatchRect,
    width: host.width,
    height: host.height,
  });
  return incremental ?? host.dirtyRect;
}

export function flushStrokeAccumulatorPrimaryBatch(
  hostInput: unknown,
  deferPost: boolean
): boolean {
  const host = hostInput as PrimaryFlushHost;
  if (host.instanceBuffer.count === 0) {
    return false;
  }

  const dabs = host.instanceBuffer.getDabsData();
  const dispatchProjective =
    host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
  const computedBbox = dispatchProjective
    ? computeSkysphereProjectiveBoundingBox(
        dabs as Parameters<typeof computeSkysphereProjectiveBoundingBox>[0],
        host.currentSkysphereProjection!,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight,
        host.currentRenderScale
      )
    : computeParametricBatchTexelBbox(
        dabs as ArrayLike<DabInstanceData>,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight
      );
  const bbox =
    computedBbox.width > 0 && computedBbox.height > 0
      ? computedBbox
      : clampTexelBoundingBox(
          host.instanceBuffer.getBoundingBox(),
          host.pingPongBuffer.textureWidth,
          host.pingPongBuffer.textureHeight
        );
  host.lastPrimaryBatchRect = rectFromBbox(bbox, host.currentRenderScale);
  host.lastPrimaryBatchLabel = 'primary-batch';
  host.pendingDualBlendRect = unionLogicalRects(
    host.pendingDualBlendRect,
    host.lastPrimaryBatchRect
  );
  host.instanceBuffer.flush();

  const encoder = host.device.createCommandEncoder({
    label: 'Brush Batch Encoder',
  });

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

  if (bbox.width > 0 && bbox.height > 0) {
    host.pingPongBuffer.copyDestToSourceTexelRect?.(encoder, bbox);
  }
  const postProcessRect = resolveIncrementalPrimaryPostRect(host, deferPost);
  host.pendingDisplayUpdateRect = unionLogicalRects(
    host.pendingDisplayUpdateRect,
    unionLogicalRects(host.lastPrimaryBatchRect, postProcessRect)
  );
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      pingPongBuffer: host.pingPongBuffer,
      setDualPostPending: (pending) => {
        host.dualPostPending = pending;
      },
      lastPrimaryBatchRect: host.lastPrimaryBatchRect,
      postProcessRect,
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
    : computeTextureBatchTexelBbox(
        dabs as ArrayLike<TextureDabInstanceData>,
        host.pingPongBuffer.textureWidth,
        host.pingPongBuffer.textureHeight
      );
  host.lastPrimaryBatchRect = rectFromBbox(textureBbox, host.currentRenderScale);
  host.lastPrimaryBatchLabel = 'primary-texture-batch';
  host.pendingDualBlendRect = unionLogicalRects(
    host.pendingDualBlendRect,
    host.lastPrimaryBatchRect
  );
  host.textureInstanceBuffer.flush();

  const encoder = host.device.createCommandEncoder({
    label: 'Texture Brush Batch Encoder',
  });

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

  if (textureBbox.width > 0 && textureBbox.height > 0) {
    host.pingPongBuffer.copyDestToSourceTexelRect?.(encoder, textureBbox);
  }
  const postProcessRect = resolveIncrementalPrimaryPostRect(host, deferPost);
  host.pendingDisplayUpdateRect = unionLogicalRects(
    host.pendingDisplayUpdateRect,
    unionLogicalRects(host.lastPrimaryBatchRect, postProcessRect)
  );
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      pingPongBuffer: host.pingPongBuffer,
      setDualPostPending: (pending) => {
        host.dualPostPending = pending;
      },
      lastPrimaryBatchRect: host.lastPrimaryBatchRect,
      postProcessRect,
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
