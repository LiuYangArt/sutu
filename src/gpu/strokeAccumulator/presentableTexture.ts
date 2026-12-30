import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';

interface PresentableTextureHost {
  lassoStroke: {
    getPresentableTexture?: () => GPUTexture | null;
    getPresentableSparsePlane?: () => SparseScratchPlane | null;
  };
  fanBrushActive?: boolean;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  dualMaskActive: boolean;
  strokeLevelPatternPreviewActive: boolean;
  dualBlendTexture?: GPUTexture;
  pingPongBuffer?: { source: GPUTexture; display: GPUTexture };
  primaryScratch?: SparseScratchPlane;
  displayScratch?: SparseScratchPlane;
  dualBlendScratch?: SparseScratchPlane;
}

export function getStrokeAccumulatorPresentableSparsePlane(
  hostInput: unknown
): SparseScratchPlane | null {
  const host = hostInput as PresentableTextureHost;
  if (host.fanBrushActive && host.primaryScratch) {
    return host.primaryScratch;
  }
  const lassoPlane = host.lassoStroke?.getPresentableSparsePlane?.();
  if (lassoPlane) return lassoPlane;
  if (host.wetEdgeEnabled && host.wetEdgeStrength > 0.01 && host.displayScratch) {
    return host.displayScratch;
  }
  if (host.dualMaskActive && host.dualBlendScratch) {
    return host.dualBlendScratch;
  }
  if (host.strokeLevelPatternPreviewActive && host.displayScratch) {
    return host.displayScratch;
  }
  return host.primaryScratch ?? null;
}

export function getStrokeAccumulatorPresentableTexture(hostInput: unknown): GPUTexture {
  const host = hostInput as PresentableTextureHost;
  const lassoTexture = host.lassoStroke?.getPresentableTexture?.();
  if (lassoTexture) return lassoTexture;
  if (host.wetEdgeEnabled && host.wetEdgeStrength > 0.01 && host.pingPongBuffer) {
    return host.pingPongBuffer.display;
  }
  if (host.dualMaskActive && host.dualBlendTexture) {
    return host.dualBlendTexture;
  }
  if (host.strokeLevelPatternPreviewActive && host.pingPongBuffer) {
    return host.pingPongBuffer.display;
  }
  return host.pingPongBuffer!.source;
}
