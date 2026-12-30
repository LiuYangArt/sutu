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
import { dispatchSecondaryMaskBatches, shouldLogSecondaryUploadDebug } from './submit';
import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import type { Rect } from '@/utils/strokeBuffer';
import type { DualBlendMode } from '@/stores/tool';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';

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
  dualMaskBuffer: {
    textureWidth: number;
    textureHeight: number;
    source: GPUTexture;
    dest: GPUTexture;
    copyDestToSourceTexelRect?: (encoder: GPUCommandEncoder, bbox: BoundingBox) => number;
  };
  dualTextureAtlas: {
    getCurrentTexture: () => { texture: GPUTexture } | null;
  };
  computeDualMaskPipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      dabs: ArrayLike<unknown>
    ) => boolean;
    dispatchProjective: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      dabs: ArrayLike<unknown>,
      projectionContext: SkysphereStrokeProjectionContext
    ) => boolean;
  };
  computeDualTextureMaskPipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      texture: GPUTexture,
      dabs: ArrayLike<unknown>
    ) => boolean;
    dispatchProjective: (
      encoder: GPUCommandEncoder,
      source: GPUTexture,
      dest: GPUTexture,
      texture: GPUTexture,
      dabs: ArrayLike<unknown>,
      projectionContext: SkysphereStrokeProjectionContext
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

  if (host.secondaryInstanceBuffer.count > 0) {
    const allDabs = host.secondaryInstanceBuffer.getDabsData() as DabInstanceData[];
    const dispatchProjective =
      host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
    const resolveChunkBbox = (chunkDabs: DabInstanceData[]): BoundingBox =>
      dispatchProjective
        ? computeSkysphereProjectiveBoundingBox(
            chunkDabs,
            host.currentSkysphereProjection!,
            host.dualMaskBuffer.textureWidth,
            host.dualMaskBuffer.textureHeight,
            host.currentRenderScale
          )
        : computeParametricBatchTexelBbox(
            chunkDabs,
            host.dualMaskBuffer.textureWidth,
            host.dualMaskBuffer.textureHeight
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
      if (
        shouldLogSecondaryUploadDebug({
          dabCount: allDabs.length,
          estimatedUploadBytes,
        })
      ) {
        console.warn('[GPUStrokeAccumulator] Dual secondary upload stats', {
          dabs: allDabs.length,
          estimatedUploadBytes,
          bbox: dualBbox,
        });
      }
    }

    const secondaryResult = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Mask Batch Encoder',
        }),
      dispatchBatch: (encoder, dabs) =>
        dispatchProjective
          ? host.computeDualMaskPipeline.dispatchProjective(
              encoder,
              host.dualMaskBuffer.source,
              host.dualMaskBuffer.dest,
              dabs,
              host.currentSkysphereProjection!
            )
          : host.computeDualMaskPipeline.dispatch(
              encoder,
              host.dualMaskBuffer.source,
              host.dualMaskBuffer.dest,
              dabs
            ),
      copyDestToSource: (encoder, dabs) => {
        const chunkBbox = resolveChunkBbox(dabs);
        if (chunkBbox.width <= 0 || chunkBbox.height <= 0) return 0;
        return host.dualMaskBuffer.copyDestToSourceTexelRect?.(encoder, chunkBbox) ?? 0;
      },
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
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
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
            host.dualMaskBuffer.textureWidth,
            host.dualMaskBuffer.textureHeight,
            host.currentRenderScale
          )
        : computeTextureBatchTexelBbox(
            chunkDabs,
            host.dualMaskBuffer.textureWidth,
            host.dualMaskBuffer.textureHeight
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
      if (
        shouldLogSecondaryUploadDebug({
          dabCount: allDabs.length,
          estimatedUploadBytes,
        })
      ) {
        console.warn('[GPUStrokeAccumulator] Dual texture secondary upload stats', {
          dabs: allDabs.length,
          estimatedUploadBytes,
          bbox: dualTextureBbox,
        });
      }
    }

    const secondaryTextureResult = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Texture Mask Batch Encoder',
        }),
      dispatchBatch: (encoder, dabs) =>
        dispatchProjective
          ? host.computeDualTextureMaskPipeline.dispatchProjective(
              encoder,
              host.dualMaskBuffer.source,
              host.dualMaskBuffer.dest,
              currentTexture.texture,
              dabs,
              host.currentSkysphereProjection!
            )
          : host.computeDualTextureMaskPipeline.dispatch(
              encoder,
              host.dualMaskBuffer.source,
              host.dualMaskBuffer.dest,
              currentTexture.texture,
              dabs
            ),
      copyDestToSource: (encoder, dabs) => {
        const chunkBbox = resolveChunkBbox(dabs);
        if (chunkBbox.width <= 0 || chunkBbox.height <= 0) return 0;
        return host.dualMaskBuffer.copyDestToSourceTexelRect?.(encoder, chunkBbox) ?? 0;
      },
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
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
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
  dualBrushMode: DualBlendMode | null;
  dualMaskActive: boolean;
  currentRenderScale: number;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  strokeMode: 'parametric' | 'texture';
  pendingDualBlendRect?: Rect | null;
  pendingDisplayUpdateRect?: Rect | null;
  fullPostProcessDirty?: boolean;
  dualBlendTouched?: boolean;
  pingPongBuffer: {
    textureWidth: number;
    textureHeight: number;
    source: GPUTexture;
    display: GPUTexture;
  };
  dualMaskBuffer: {
    source: GPUTexture;
  };
  dualBlendTexture: GPUTexture;
  computeDualBlendPipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      primaryInputTexture: GPUTexture,
      dualMaskTexture: GPUTexture,
      outputTexture: GPUTexture,
      rect: Rect,
      mode: number,
      renderScale: number
    ) => void;
  };
  wetEdgePipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      inputTexture: GPUTexture,
      outputTexture: GPUTexture,
      rect: Rect,
      hardness: number,
      strength: number,
      renderScale: number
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
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    logicalRect: Rect
  ) => GPUTexture | null;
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
    host.width ?? Math.ceil(host.pingPongBuffer.textureWidth / (host.currentRenderScale || 1));
  const logicalHeight =
    host.height ?? Math.ceil(host.pingPongBuffer.textureHeight / (host.currentRenderScale || 1));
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

  const encoder = host.device.createCommandEncoder({
    label: 'Dual Blend Encoder',
  });

  const primaryInputTexture = host.applyStrokeLevelPatternPass(
    encoder,
    host.pingPongBuffer.source,
    host.pingPongBuffer.display,
    rect
  );
  if (!primaryInputTexture) {
    return;
  }

  host.pushDiagnosticEvent('dual-blend-dispatch', {
    mode: host.dualBrushMode,
    rectWidth: Math.max(0, rect.right - rect.left),
    rectHeight: Math.max(0, rect.bottom - rect.top),
    renderScale: host.currentRenderScale,
  });

  host.dualBlendTouched = true;
  host.computeDualBlendPipeline.dispatch(
    encoder,
    primaryInputTexture,
    host.dualMaskBuffer.source,
    host.dualBlendTexture,
    rect,
    mapDualBlendMode(host.dualBrushMode),
    host.currentRenderScale
  );

  if (host.wetEdgeEnabled && host.wetEdgeStrength > 0.01) {
    const wetDebug = host.beginWetEdgeDebug('dual');
    const hardness = host.strokeMode === 'texture' ? 0.0 : host.wetEdgeHardness;
    host.wetEdgePipeline.dispatch(
      encoder,
      host.dualBlendTexture,
      host.pingPongBuffer.display,
      rect,
      hardness,
      host.wetEdgeStrength,
      host.currentRenderScale
    );
    host.endWetEdgeDebug('dual', wetDebug.start, wetDebug.label);
  }

  host.submitEncoder(encoder, 'Dual Blend Encoder');
  host.pendingDisplayUpdateRect = unionLogicalRects(host.pendingDisplayUpdateRect, rect);
  host.requestPreviewUpdate(null);
}
