interface PresentableTextureHost {
  lassoStroke: { getPresentableTexture: () => GPUTexture | null };
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  dualMaskActive: boolean;
  strokeLevelPatternPreviewActive: boolean;
  dualBlendTexture: GPUTexture;
  pingPongBuffer: { source: GPUTexture; display: GPUTexture };
}

export function getStrokeAccumulatorPresentableTexture(hostInput: unknown): GPUTexture {
  const host = hostInput as PresentableTextureHost;
  const lassoTexture = host.lassoStroke.getPresentableTexture();
  if (lassoTexture) return lassoTexture;
  if (host.wetEdgeEnabled && host.wetEdgeStrength > 0.01) return host.pingPongBuffer.display;
  if (host.dualMaskActive) return host.dualBlendTexture;
  if (host.strokeLevelPatternPreviewActive) return host.pingPongBuffer.display;
  return host.pingPongBuffer.source;
}
