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
import {
  buildParametricDabTightAabbs,
  buildSparseAccumulationItems,
  buildTextureDabTightAabbs,
} from './sparseTileDispatch';
import { createPrimaryFlushFinalizeHost, finalizePrimaryFlush } from './submit';

import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import type { Rect } from '@/utils/strokeBuffer';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import type { PreparedTileBinning } from '@/gpu/pipeline/computeDabTileBinning';
import type { SparseTileComputeDispatchItem } from '@/gpu/pipeline/computeBrushUniforms';
import type { SparseScratchPlane, SparseScratchTilePool } from '@/gpu/resources/SparseScratchPool';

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
  scratchPool: SparseScratchTilePool;
  primaryScratch: SparseScratchPlane;
  computeBrushPipeline: {
    dispatchSparseTiles: (
      encoder: GPUCommandEncoder,
      dabs: DabInstanceData[],
      resolveTiles: (
        batchBbox: BoundingBox,
        binning: PreparedTileBinning
      ) => readonly SparseTileComputeDispatchItem[],
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
    dispatchProjectiveSparseTiles: (
      encoder: GPUCommandEncoder,
      dabs: DabInstanceData[],
      projectionContext: SkysphereStrokeProjectionContext,
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[],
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
    dispatchSparseTiles: (
      encoder: GPUCommandEncoder,
      brushTexture: {
        texture: GPUTexture;
        view: GPUTextureView;
        sampler: GPUSampler;
        width: number;
        height: number;
      },
      dabs: TextureDabInstanceData[],
      resolveTiles: (
        batchBbox: BoundingBox,
        binning: PreparedTileBinning
      ) => readonly SparseTileComputeDispatchItem[],
      patternTexture: GPUTexture | null,
      patternSettings: unknown,
      noiseTexture: GPUTexture,
      noiseEnabled: boolean,
      flowScale: number,
      noiseSize: number,
      noiseSizeJitter: number,
      noiseDensityJitter: number
    ) => boolean;
    dispatchProjectiveSparseTiles: (
      encoder: GPUCommandEncoder,
      brushTexture: {
        texture: GPUTexture;
        view: GPUTextureView;
        sampler: GPUSampler;
        width: number;
        height: number;
      },
      dabs: TextureDabInstanceData[],
      projectionContext: SkysphereStrokeProjectionContext,
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[],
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
    applyWetEdgeToDisplay: (encoder, inputPlane, context, hardness, logicalRect) =>
      host.applyWetEdgeToDisplay(encoder, inputPlane, context, hardness, logicalRect),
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

  const dabs = host.instanceBuffer.getDabsData() as DabInstanceData[];
  const dispatchProjective =
    host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
  const computedBbox = dispatchProjective
    ? computeSkysphereProjectiveBoundingBox(
        dabs,
        host.currentSkysphereProjection!,
        host.primaryScratch.textureWidth,
        host.primaryScratch.textureHeight,
        host.currentRenderScale
      )
    : computeParametricBatchTexelBbox(
        dabs,
        host.primaryScratch.textureWidth,
        host.primaryScratch.textureHeight
      );
  const bbox =
    computedBbox.width > 0 && computedBbox.height > 0
      ? computedBbox
      : clampTexelBoundingBox(
          host.instanceBuffer.getBoundingBox(),
          host.primaryScratch.textureWidth,
          host.primaryScratch.textureHeight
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

  const workTile = host.scratchPool.workTile;
  const success = dispatchProjective
    ? host.computeBrushPipeline.dispatchProjectiveSparseTiles(
        encoder,
        dabs,
        host.currentSkysphereProjection!,
        (batchBbox) =>
          buildSparseAccumulationItems({
            encoder,
            plane: host.primaryScratch,
            workTile,
            bbox: batchBbox,
          }),
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      )
    : host.computeBrushPipeline.dispatchSparseTiles(
        encoder,
        dabs,
        (batchBbox, binning) =>
          buildSparseAccumulationItems({
            encoder,
            plane: host.primaryScratch,
            workTile,
            bbox: batchBbox,
            binning,
            zeroTile: host.scratchPool.zeroTile,
            dabBounds: binning.enabled ? undefined : buildParametricDabTightAabbs(dabs),
          }),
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

  const postProcessRect = resolveIncrementalPrimaryPostRect(host, deferPost);
  host.pendingDisplayUpdateRect = unionLogicalRects(
    host.pendingDisplayUpdateRect,
    unionLogicalRects(host.lastPrimaryBatchRect, postProcessRect)
  );
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      primaryScratch: host.primaryScratch,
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

  const dabs = host.textureInstanceBuffer.getDabsData() as TextureDabInstanceData[];
  const dispatchProjective =
    host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
  const textureBbox = dispatchProjective
    ? computeSkysphereProjectiveTextureBoundingBox(
        dabs,
        host.currentSkysphereProjection!,
        host.primaryScratch.textureWidth,
        host.primaryScratch.textureHeight,
        host.currentRenderScale
      )
    : computeTextureBatchTexelBbox(
        dabs,
        host.primaryScratch.textureWidth,
        host.primaryScratch.textureHeight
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

  const workTile = host.scratchPool.workTile;
  const success = dispatchProjective
    ? host.computeTextureBrushPipeline.dispatchProjectiveSparseTiles(
        encoder,
        currentTexture,
        dabs,
        host.currentSkysphereProjection!,
        (batchBbox) =>
          buildSparseAccumulationItems({
            encoder,
            plane: host.primaryScratch,
            workTile,
            bbox: batchBbox,
          }),
        host.patternCache.getTexture(),
        host.currentPatternSettings,
        host.noiseTexture,
        host.currentNoiseEnabled,
        1.0,
        host.currentNoiseSize,
        host.currentNoiseSizeJitter,
        host.currentNoiseDensityJitter
      )
    : host.computeTextureBrushPipeline.dispatchSparseTiles(
        encoder,
        currentTexture,
        dabs,
        (batchBbox, binning) =>
          buildSparseAccumulationItems({
            encoder,
            plane: host.primaryScratch,
            workTile,
            bbox: batchBbox,
            binning,
            zeroTile: host.scratchPool.zeroTile,
            dabBounds: binning.enabled ? undefined : buildTextureDabTightAabbs(dabs, 0),
          }),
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

  const postProcessRect = resolveIncrementalPrimaryPostRect(host, deferPost);
  host.pendingDisplayUpdateRect = unionLogicalRects(
    host.pendingDisplayUpdateRect,
    unionLogicalRects(host.lastPrimaryBatchRect, postProcessRect)
  );
  return finalizePrimaryFlush(
    createPrimaryFlushFinalizeHost({
      wetEdgeEnabled: host.wetEdgeEnabled,
      wetEdgeStrength: host.wetEdgeStrength,
      primaryScratch: host.primaryScratch,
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
