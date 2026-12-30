import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';

interface DestroyHost {
  device: GPUDevice;
  uncapturedErrorHandler: ((event: GPUUncapturedErrorEvent) => void) | null;
  currentPreviewPromise: Promise<void> | null;
  previewReadbackBuffer: GPUBuffer | null;
  previewReadbackBufferSizeBytes: number;
  previewReadbackEnabled: boolean;
  previewNeedsUpdate: boolean;
  previewUpdatePending: boolean;
  previewReadbackRecreatePending: boolean;
  pendingPreviewRect: { left: number; top: number; right: number; bottom: number } | null;
  primaryScratch?: { destroy: () => void };
  displayScratch?: { destroy: () => void };
  dualMaskScratch?: { destroy: () => void };
  dualBlendScratch?: { destroy: () => void };
  scratchPool?: { destroy: () => void };
  pingPongBuffer?: { destroy: () => void };
  dualMaskBuffer?: { destroy: () => void };
  instanceBuffer: { destroy: () => void };
  computeBrushPipeline: { destroy: () => void };
  fanBrush: { destroy: () => void };
  lassoStroke: { destroy: () => void };
  textureInstanceBuffer: { destroy: () => void };
  computeTextureBrushPipeline: { destroy: () => void };
  textureAtlas: { destroy: () => void };
  secondaryInstanceBuffer: { destroy: () => void };
  secondaryTextureInstanceBuffer: { destroy: () => void };
  dualBlendTexture?: GPUTexture;
  dualTextureAtlas: { destroy: () => void };
  computeDualMaskPipeline: { destroy: () => void };
  computeDualTextureMaskPipeline: { destroy: () => void };
  computeDualBlendPipeline: { destroy: () => void };
  wetEdgePipeline: { destroy: () => void };
  noiseTexture: GPUTexture;
}

export function destroyStrokeAccumulatorResources(hostInput: unknown): void {
  const host = hostInput as DestroyHost;
  if (host.uncapturedErrorHandler) {
    host.device.removeEventListener('uncapturederror', host.uncapturedErrorHandler);
    host.uncapturedErrorHandler = null;
  }

  const pendingPreviewPromise = host.currentPreviewPromise;
  const currentReadbackBuffer = host.previewReadbackBuffer;
  host.currentPreviewPromise = null;
  host.previewReadbackBuffer = null;
  host.previewReadbackBufferSizeBytes = 0;
  host.previewReadbackEnabled = false;
  host.previewNeedsUpdate = false;
  host.previewUpdatePending = false;
  host.previewReadbackRecreatePending = false;
  host.pendingPreviewRect = null;

  host.primaryScratch?.destroy();
  host.displayScratch?.destroy();
  host.dualMaskScratch?.destroy();
  host.dualBlendScratch?.destroy();
  host.scratchPool?.destroy();
  host.pingPongBuffer?.destroy();
  host.dualMaskBuffer?.destroy();

  void Promise.allSettled([pendingPreviewPromise ?? Promise.resolve()]).finally(() => {
    deferGpuResourceDestroy(
      host.device,
      host.instanceBuffer,
      host.computeBrushPipeline,
      host.fanBrush,
      host.lassoStroke,
      host.textureInstanceBuffer,
      host.computeTextureBrushPipeline,
      host.textureAtlas,
      host.secondaryInstanceBuffer,
      host.secondaryTextureInstanceBuffer,
      host.dualBlendTexture,
      host.dualTextureAtlas,
      host.computeDualMaskPipeline,
      host.computeDualTextureMaskPipeline,
      host.computeDualBlendPipeline,
      host.wetEdgePipeline,
      host.noiseTexture,
      currentReadbackBuffer
    );
  });
}
