import { mapDualBlendMode, rectFromBbox } from './utils';
import {
  computeSkysphereProjectiveBoundingBox,
  computeSkysphereProjectiveTextureBoundingBox,
} from '../skysphereProjectiveBounds';
import {
  computeParametricBatchTexelBbox,
  computeTextureBatchTexelBbox,
  padAndClampLogicalRect,
  unionLogicalRects,
} from './batchWriteback';
import {
  buildParametricDabTightAabbs,
  buildSparseAccumulationItems,
  buildSparseDualBlendItems,
  buildSparseWetEdgeItems,
  buildTextureDabTightAabbs,
} from './sparseTileDispatch';
import { buildStrokeAccumulatorScaledBoundingBox } from './postProcess';
import { dispatchSecondaryMaskBatches, shouldLogSecondaryUploadDebug } from './submit';
import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import type { Rect } from '@/utils/strokeBuffer';
import type { DualBlendMode } from '@/stores/tool';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import type { SparseTileComputeDispatchItem } from '@/gpu/pipeline/computeBrushUniforms';
import type { DualBlendSparseTileItem } from '@/gpu/pipeline/ComputeDualBlendPipeline';
import type { WetEdgeSparseTileItem } from '@/gpu/pipeline/ComputeWetEdgePipeline';
import type { SparseScratchPlane, SparseScratchTilePool } from '@/gpu/resources/SparseScratchPool';

interface SecondaryFlushHost {
  secondaryInstanceBuffer: {
    count: number;
    getDabsData: () => ArrayLike<unknown> & { length: number };
    clear: () => void;
  };
  secondaryTextureInstanceBuffer: {
    count: number;
    getDabsData: () => ArrayLike<unknown> & { length: number };
    clear: () => void;
  };
  scratchPool: SparseScratchTilePool;
  dualMaskScratch: SparseScratchPlane;
  dualTextureAtlas: {
    getCurrentTexture: () => { texture: GPUTexture } | null;
  };
  computeDualMaskPipeline: {
    dispatchSparseTiles: (
      encoder: GPUCommandEncoder,
      dabs: DabInstanceData[],
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
    ) => boolean;
    dispatchProjectiveSparseTiles: (
      encoder: GPUCommandEncoder,
      dabs: DabInstanceData[],
      projectionContext: SkysphereStrokeProjectionContext,
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
    ) => boolean;
  };
  computeDualTextureMaskPipeline: {
    dispatchSparseTiles: (
      encoder: GPUCommandEncoder,
      texture: GPUTexture,
      dabs: TextureDabInstanceData[],
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
    ) => boolean;
    dispatchProjectiveSparseTiles: (
      encoder: GPUCommandEncoder,
      texture: GPUTexture,
      dabs: TextureDabInstanceData[],
      projectionContext: SkysphereStrokeProjectionContext,
      resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
    ) => boolean;
  };
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  addPendingPreviewRect: (rect: Rect | null) => void;
  pushDiagnosticEvent: (kind: string, payload: Record<string, unknown>) => void;
  shouldLogUploadDebug: () => boolean;
  requestCpuFallback: (reason: string) => void;
  currentRenderScale: number;
  fallbackRequest: string | null;
  dualMaskCopyCount: number;
  dualMaskCopyPixels: number;
  diagDualMaskCopyCount: number;
  diagDualMaskCopyPixels: number;
  lastDualBatchRect: Rect | null;
  lastDualBatchLabel: string | null;
  pendingDualBlendRect?: Rect | null;
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: SkysphereStrokeProjectionContext | null;
}

export function flushStrokeAccumulatorSecondaryBatches(hostInput: unknown): boolean {
  const host = hostInput as SecondaryFlushHost;
  let didFlush = false;
  const maxDabsPerDispatch = 128;
  const workTile = host.scratchPool.workTile;

  if (host.secondaryInstanceBuffer.count > 0) {
    const allDabs = host.secondaryInstanceBuffer.getDabsData() as DabInstanceData[];
    const dispatchProjective =
      host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
    const resolveChunkBbox = (chunkDabs: DabInstanceData[]): BoundingBox =>
      dispatchProjective
        ? computeSkysphereProjectiveBoundingBox(
            chunkDabs,
            host.currentSkysphereProjection!,
            host.dualMaskScratch.textureWidth,
            host.dualMaskScratch.textureHeight,
            host.currentRenderScale
          )
        : computeParametricBatchTexelBbox(
            chunkDabs,
            host.dualMaskScratch.textureWidth,
            host.dualMaskScratch.textureHeight
          );
    const dualBbox = resolveChunkBbox(allDabs);
    host.lastDualBatchRect = rectFromBbox(dualBbox, host.currentRenderScale);
    host.lastDualBatchLabel = 'dual-batch';
    host.pendingDualBlendRect = unionLogicalRects(
      host.pendingDualBlendRect,
      host.lastDualBatchRect
    );
    host.addPendingPreviewRect(host.lastDualBatchRect);
    host.secondaryInstanceBuffer.clear();

    if (host.shouldLogUploadDebug()) {
      const estimatedUploadBytes = allDabs.length * 48;
      if (shouldLogSecondaryUploadDebug({ dabCount: allDabs.length, estimatedUploadBytes })) {
        console.warn('[GPUStrokeAccumulator] Dual secondary upload stats', {
          dabs: allDabs.length,
          estimatedUploadBytes,
          bbox: dualBbox,
        });
      }
    }

    let copiedPixelsInChunk = 0;
    const secondaryResult = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Mask Batch Encoder',
        }),
      dispatchBatch: (encoder, dabs) => {
        copiedPixelsInChunk = 0;
        const resolveTiles = (batchBbox: BoundingBox) => {
          const items = buildSparseAccumulationItems({
            encoder,
            plane: host.dualMaskScratch,
            workTile,
            bbox: batchBbox,
            zeroTile: dispatchProjective ? undefined : host.scratchPool.zeroTile,
            dabBounds: dispatchProjective ? undefined : buildParametricDabTightAabbs(dabs),
          });
          for (const item of items) {
            if (item.copyBackToInput) copiedPixelsInChunk += item.bbox.width * item.bbox.height;
          }
          return items;
        };
        return dispatchProjective
          ? host.computeDualMaskPipeline.dispatchProjectiveSparseTiles(
              encoder,
              dabs,
              host.currentSkysphereProjection!,
              resolveTiles
            )
          : host.computeDualMaskPipeline.dispatchSparseTiles(encoder, dabs, resolveTiles);
      },
      copyDestToSource: () => copiedPixelsInChunk,
      onDispatchFailed: () => {
        host.requestCpuFallback('GPU dual mask compute failed');
      },
      submit: (encoder) => host.submitEncoder(encoder, 'Dual Mask Batch Encoder'),
    });
    host.dualMaskCopyCount += secondaryResult.dispatchCount;
    host.dualMaskCopyPixels += secondaryResult.copiedPixels;
    host.diagDualMaskCopyCount += secondaryResult.dispatchCount;
    host.diagDualMaskCopyPixels += secondaryResult.copiedPixels;
    host.pushDiagnosticEvent('dual-secondary-flush', {
      kind: 'parametric',
      dabs: allDabs.length,
      dispatchCount: secondaryResult.dispatchCount,
      bbox: dualBbox,
      textureWidth: host.dualMaskScratch.textureWidth,
      textureHeight: host.dualMaskScratch.textureHeight,
      cumulativeCopyCount: host.dualMaskCopyCount,
    });
    if (host.fallbackRequest) {
      return false;
    }
    didFlush = didFlush || secondaryResult.didFlush;
  }

  if (host.secondaryTextureInstanceBuffer.count > 0) {
    const currentTexture = host.dualTextureAtlas.getCurrentTexture();
    if (!currentTexture) {
      console.warn('[GPUStrokeAccumulator] No texture available for dual brush');
      host.secondaryTextureInstanceBuffer.clear();
      return didFlush;
    }

    const allDabs = host.secondaryTextureInstanceBuffer.getDabsData() as TextureDabInstanceData[];
    const dispatchProjective =
      host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
    const resolveChunkBbox = (chunkDabs: TextureDabInstanceData[]): BoundingBox =>
      dispatchProjective
        ? computeSkysphereProjectiveTextureBoundingBox(
            chunkDabs,
            host.currentSkysphereProjection!,
            host.dualMaskScratch.textureWidth,
            host.dualMaskScratch.textureHeight,
            host.currentRenderScale
          )
        : computeTextureBatchTexelBbox(
            chunkDabs,
            host.dualMaskScratch.textureWidth,
            host.dualMaskScratch.textureHeight
          );
    const dualTextureBbox = resolveChunkBbox(allDabs);
    host.lastDualBatchRect = rectFromBbox(dualTextureBbox, host.currentRenderScale);
    host.lastDualBatchLabel = 'dual-texture-batch';
    host.pendingDualBlendRect = unionLogicalRects(
      host.pendingDualBlendRect,
      host.lastDualBatchRect
    );
    host.addPendingPreviewRect(host.lastDualBatchRect);
    host.secondaryTextureInstanceBuffer.clear();

    if (host.shouldLogUploadDebug()) {
      const estimatedUploadBytes = allDabs.length * 48;
      if (shouldLogSecondaryUploadDebug({ dabCount: allDabs.length, estimatedUploadBytes })) {
        console.warn('[GPUStrokeAccumulator] Dual texture secondary upload stats', {
          dabs: allDabs.length,
          estimatedUploadBytes,
          bbox: dualTextureBbox,
        });
      }
    }

    let copiedPixelsInChunk = 0;
    const secondaryTextureResult = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Texture Mask Batch Encoder',
        }),
      dispatchBatch: (encoder, dabs) => {
        copiedPixelsInChunk = 0;
        const resolveTiles = (batchBbox: BoundingBox) => {
          const items = buildSparseAccumulationItems({
            encoder,
            plane: host.dualMaskScratch,
            workTile,
            bbox: batchBbox,
            zeroTile: dispatchProjective ? undefined : host.scratchPool.zeroTile,
            dabBounds: dispatchProjective ? undefined : buildTextureDabTightAabbs(dabs, 1),
          });
          for (const item of items) {
            if (item.copyBackToInput) copiedPixelsInChunk += item.bbox.width * item.bbox.height;
          }
          return items;
        };
        return dispatchProjective
          ? host.computeDualTextureMaskPipeline.dispatchProjectiveSparseTiles(
              encoder,
              currentTexture.texture,
              dabs,
              host.currentSkysphereProjection!,
              resolveTiles
            )
          : host.computeDualTextureMaskPipeline.dispatchSparseTiles(
              encoder,
              currentTexture.texture,
              dabs,
              resolveTiles
            );
      },
      copyDestToSource: () => copiedPixelsInChunk,
      onDispatchFailed: () => {
        host.requestCpuFallback('GPU dual texture mask compute failed');
      },
      submit: (encoder) => host.submitEncoder(encoder, 'Dual Texture Mask Batch Encoder'),
    });
    host.dualMaskCopyCount += secondaryTextureResult.dispatchCount;
    host.dualMaskCopyPixels += secondaryTextureResult.copiedPixels;
    host.diagDualMaskCopyCount += secondaryTextureResult.dispatchCount;
    host.diagDualMaskCopyPixels += secondaryTextureResult.copiedPixels;
    host.pushDiagnosticEvent('dual-secondary-flush', {
      kind: 'texture',
      dabs: allDabs.length,
      dispatchCount: secondaryTextureResult.dispatchCount,
      bbox: dualTextureBbox,
      textureWidth: host.dualMaskScratch.textureWidth,
      textureHeight: host.dualMaskScratch.textureHeight,
      cumulativeCopyCount: host.dualMaskCopyCount,
    });
    if (host.fallbackRequest) {
      return false;
    }
    didFlush = didFlush || secondaryTextureResult.didFlush;
  }

  return didFlush;
}

interface DualBlendHost {
  width?: number;
  height?: number;
  lastDualBlendRect?: Rect | null;
  dualBrushMode: DualBlendMode | null;
  dualMaskActive: boolean;
  currentRenderScale: number;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  strokeMode: 'parametric' | 'texture';
  pendingDualBlendRect?: Rect | null;
  pendingDisplayUpdateRect?: Rect | null;
  fullPostProcessDirty?: boolean;
  scratchPool: SparseScratchTilePool;
  primaryScratch: SparseScratchPlane;
  displayScratch: SparseScratchPlane;
  dualMaskScratch: SparseScratchPlane;
  dualBlendScratch: SparseScratchPlane;
  computeDualBlendPipeline: {
    dispatchTiles: (
      encoder: GPUCommandEncoder,
      items: readonly DualBlendSparseTileItem[],
      blendMode: number
    ) => void;
  };
  wetEdgePipeline: {
    dispatchTiles: (
      encoder: GPUCommandEncoder,
      items: readonly WetEdgeSparseTileItem[],
      hardness: number,
      strength: number
    ) => void;
  };
  wetEdgeHardness: number;
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  hasDirtyRect: (rect: Rect) => boolean;
  getCombinedDirtyRect: () => Rect;
  applyStrokeLevelPatternPass: (
    encoder: GPUCommandEncoder,
    inputPlane: SparseScratchPlane,
    outputPlane: SparseScratchPlane,
    logicalRect: Rect
  ) => SparseScratchPlane | null;
  beginWetEdgeDebug: (context: string) => { start: number; label: string | null };
  endWetEdgeDebug: (context: string, start: number, label: string | null) => void;
  pushDiagnosticEvent: (kind: string, payload: Record<string, unknown>) => void;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export function applyStrokeAccumulatorDualBlend(hostInput: unknown): void {
  const host = hostInput as DualBlendHost;
  if (!host.dualBrushMode || !host.dualMaskActive) {
    return;
  }

  const logicalWidth =
    host.width ?? Math.ceil(host.primaryScratch.textureWidth / (host.currentRenderScale || 1));
  const logicalHeight =
    host.height ?? Math.ceil(host.primaryScratch.textureHeight / (host.currentRenderScale || 1));
  let rect: Rect;
  if (host.fullPostProcessDirty) {
    host.fullPostProcessDirty = false;
    rect = host.getCombinedDirtyRect();
  } else {
    const incremental = padAndClampLogicalRect({
      rect: host.pendingDualBlendRect,
      width: logicalWidth,
      height: logicalHeight,
    });
    rect = incremental ?? host.getCombinedDirtyRect();
  }
  host.pendingDualBlendRect = null;

  if (!host.hasDirtyRect(rect)) {
    return;
  }

  const bbox = buildStrokeAccumulatorScaledBoundingBox({
    rect,
    renderScale: host.currentRenderScale,
    textureWidth: host.primaryScratch.textureWidth,
    textureHeight: host.primaryScratch.textureHeight,
    hasDirtyRect: (candidate) => host.hasDirtyRect(candidate),
  });
  if (!bbox) {
    return;
  }

  const encoder = host.device.createCommandEncoder({
    label: 'Dual Blend Encoder',
  });

  const primaryInputPlane = host.applyStrokeLevelPatternPass(
    encoder,
    host.primaryScratch,
    host.displayScratch,
    rect
  );
  if (!primaryInputPlane) {
    return;
  }

  host.pushDiagnosticEvent('dual-blend-dispatch', {
    mode: host.dualBrushMode,
    rectWidth: Math.max(0, rect.right - rect.left),
    rectHeight: Math.max(0, rect.bottom - rect.top),
    renderScale: host.currentRenderScale,
  });

  const dualBlendItems = buildSparseDualBlendItems({
    encoder,
    primaryPlane: primaryInputPlane,
    dualMaskPlane: host.dualMaskScratch,
    outputPlane: host.dualBlendScratch,
    zeroTile: host.scratchPool.zeroTile,
    // These modes map a missing mask to zero alpha. Wet edge may have
    // already written the primary pattern into the final display plane.
    skipUnmasked:
      !(host.wetEdgeEnabled && host.wetEdgeStrength > 0.01) &&
      (host.dualBrushMode === 'darken' ||
        host.dualBrushMode === 'multiply' ||
        host.dualBrushMode === 'colorBurn' ||
        host.dualBrushMode === 'linearBurn'),
    bbox,
  });
  host.computeDualBlendPipeline.dispatchTiles(
    encoder,
    dualBlendItems,
    mapDualBlendMode(host.dualBrushMode)
  );

  if (host.wetEdgeEnabled && host.wetEdgeStrength > 0.01) {
    const wetDebug = host.beginWetEdgeDebug('dual');
    const hardness = host.strokeMode === 'texture' ? 0.0 : host.wetEdgeHardness;
    const wetItems = buildSparseWetEdgeItems({
      encoder,
      inputPlane: host.dualBlendScratch,
      outputPlane: host.displayScratch,
      bbox,
    });
    host.wetEdgePipeline.dispatchTiles(encoder, wetItems, hardness, host.wetEdgeStrength);
    host.endWetEdgeDebug('dual', wetDebug.start, wetDebug.label);
  }

  host.submitEncoder(encoder, 'Dual Blend Encoder');
  host.lastDualBlendRect = rect;
  host.pendingDisplayUpdateRect = unionLogicalRects(host.pendingDisplayUpdateRect, rect);
  host.requestPreviewUpdate(null);
}
