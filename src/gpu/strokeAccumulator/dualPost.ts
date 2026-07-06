import { mapDualBlendMode } from './utils';
import { computeDabsBoundingBox, computeTextureDabsBoundingBox, rectFromBbox } from './utils';
import {
  computeSkysphereProjectiveBoundingBox,
  computeSkysphereProjectiveTextureBoundingBox,
} from '../skysphereProjectiveBounds';
import {
  computeSecondaryDispatchMetrics,
  dispatchSecondaryMaskBatches,
  shouldLogSecondaryUploadDebug,
} from './submit';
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
    copySourceToDest: (encoder: GPUCommandEncoder) => void;
    swap: () => void;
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
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: SkysphereStrokeProjectionContext | null;
}

export function flushStrokeAccumulatorSecondaryBatches(hostInput: unknown): boolean {
  const host = hostInput as SecondaryFlushHost;
  let didFlush = false;
  const maxDabsPerDispatch = 128;

  if (host.secondaryInstanceBuffer.count > 0) {
    const allDabs = host.secondaryInstanceBuffer.getDabsData() as unknown as Parameters<
      typeof computeDabsBoundingBox
    >[0];
    const dispatchProjective =
      host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
    const dualBbox = dispatchProjective
      ? computeSkysphereProjectiveBoundingBox(
          allDabs,
          host.currentSkysphereProjection!,
          host.dualMaskBuffer.textureWidth,
          host.dualMaskBuffer.textureHeight,
          host.currentRenderScale
        )
      : computeDabsBoundingBox(
          allDabs,
          host.dualMaskBuffer.textureWidth,
          host.dualMaskBuffer.textureHeight
        );
    const metrics = computeSecondaryDispatchMetrics({
      dabCount: allDabs.length,
      maxDabsPerDispatch,
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
    });
    host.dualMaskCopyCount += metrics.dispatchCount;
    host.dualMaskCopyPixels += metrics.copiedPixels;
    host.diagDualMaskCopyCount += metrics.dispatchCount;
    host.diagDualMaskCopyPixels += metrics.copiedPixels;
    host.lastDualBatchRect = rectFromBbox(dualBbox, host.currentRenderScale);
    host.lastDualBatchLabel = 'dual-batch';
    host.addPendingPreviewRect(host.lastDualBatchRect);
    host.secondaryInstanceBuffer.clear();

    host.pushDiagnosticEvent('dual-secondary-flush', {
      kind: 'parametric',
      dabs: allDabs.length,
      dispatchCount: metrics.dispatchCount,
      bbox: dualBbox,
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
      cumulativeCopyCount: host.dualMaskCopyCount,
    });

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

    const secondaryDidFlush = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Mask Batch Encoder',
        }),
      copySourceToDest: (encoder) => host.dualMaskBuffer.copySourceToDest(encoder),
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
      onDispatchFailed: () => {
        host.requestCpuFallback('GPU dual mask compute failed');
      },
      swap: () => host.dualMaskBuffer.swap(),
      submit: (encoder) => host.submitEncoder(encoder, 'Dual Mask Batch Encoder'),
    });
    if (host.fallbackRequest) {
      return false;
    }
    didFlush = didFlush || secondaryDidFlush;
  }

  if (host.secondaryTextureInstanceBuffer.count > 0) {
    const currentTexture = host.dualTextureAtlas.getCurrentTexture();
    if (!currentTexture) {
      console.warn('[GPUStrokeAccumulator] No texture available for dual brush');
      host.secondaryTextureInstanceBuffer.clear();
      return didFlush;
    }

    const allDabs = host.secondaryTextureInstanceBuffer.getDabsData() as unknown as Parameters<
      typeof computeTextureDabsBoundingBox
    >[0];
    const dispatchProjective =
      host.currentSurfaceMode === 'skysphere3d' && host.currentSkysphereProjection !== null;
    const dualTextureBbox = dispatchProjective
      ? computeSkysphereProjectiveTextureBoundingBox(
          allDabs,
          host.currentSkysphereProjection!,
          host.dualMaskBuffer.textureWidth,
          host.dualMaskBuffer.textureHeight,
          host.currentRenderScale
        )
      : computeTextureDabsBoundingBox(
          allDabs,
          host.dualMaskBuffer.textureWidth,
          host.dualMaskBuffer.textureHeight
        );
    const metrics = computeSecondaryDispatchMetrics({
      dabCount: allDabs.length,
      maxDabsPerDispatch,
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
    });
    host.dualMaskCopyCount += metrics.dispatchCount;
    host.dualMaskCopyPixels += metrics.copiedPixels;
    host.diagDualMaskCopyCount += metrics.dispatchCount;
    host.diagDualMaskCopyPixels += metrics.copiedPixels;
    host.lastDualBatchRect = rectFromBbox(dualTextureBbox, host.currentRenderScale);
    host.lastDualBatchLabel = 'dual-texture-batch';
    host.addPendingPreviewRect(host.lastDualBatchRect);
    host.secondaryTextureInstanceBuffer.clear();

    host.pushDiagnosticEvent('dual-secondary-flush', {
      kind: 'texture',
      dabs: allDabs.length,
      dispatchCount: metrics.dispatchCount,
      bbox: dualTextureBbox,
      textureWidth: host.dualMaskBuffer.textureWidth,
      textureHeight: host.dualMaskBuffer.textureHeight,
      cumulativeCopyCount: host.dualMaskCopyCount,
    });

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

    const secondaryTextureDidFlush = dispatchSecondaryMaskBatches({
      allDabs,
      maxDabsPerDispatch,
      createEncoder: () =>
        host.device.createCommandEncoder({
          label: 'Dual Texture Mask Batch Encoder',
        }),
      copySourceToDest: (encoder) => host.dualMaskBuffer.copySourceToDest(encoder),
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
      onDispatchFailed: () => {
        host.requestCpuFallback('GPU dual texture mask compute failed');
      },
      swap: () => host.dualMaskBuffer.swap(),
      submit: (encoder) => host.submitEncoder(encoder, 'Dual Texture Mask Batch Encoder'),
    });
    if (host.fallbackRequest) {
      return false;
    }
    didFlush = didFlush || secondaryTextureDidFlush;
  }

  return didFlush;
}

interface DualBlendHost {
  dualBrushMode: DualBlendMode | null;
  dualMaskActive: boolean;
  currentRenderScale: number;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  strokeMode: 'parametric' | 'texture';
  pingPongBuffer: {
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

  const rect = host.getCombinedDirtyRect();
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
  host.requestPreviewUpdate(null);
}
