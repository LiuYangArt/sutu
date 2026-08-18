import { useCallback, type MutableRefObject } from 'react';
import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { LassoStrokePoint } from '@/gpu/lassoStroke/lassoTessellation';
import type { LassoTextureRenderSettings } from '@/gpu/lassoStroke/LassoTextureStrokePipeline';
import {
  prewarmAccumulatorLassoTexture,
  renderAccumulatorLassoTexture,
  type GPUStrokeAccumulator,
  type RenderBackend,
  type StrokeCompositeMode,
} from '@/gpu';

interface UseLassoTextureRendererParams {
  backend: RenderBackend;
  gpuBufferRef: MutableRefObject<GPUStrokeAccumulator | null>;
  strokeOpacityRef: MutableRefObject<number>;
  strokeCompositeModeRef: MutableRefObject<StrokeCompositeMode>;
}

export function useLassoTextureRenderer({
  backend,
  gpuBufferRef,
  strokeOpacityRef,
  strokeCompositeModeRef,
}: UseLassoTextureRendererParams) {
  const renderLassoTexture = useCallback(
    (points: readonly LassoStrokePoint[], settings: LassoTextureRenderSettings) => {
      if (backend !== 'gpu' || !gpuBufferRef.current) {
        throw new Error('Lasso Texture requires WebGPU');
      }
      strokeOpacityRef.current = 1;
      strokeCompositeModeRef.current = 'paint';
      return renderAccumulatorLassoTexture(gpuBufferRef.current, points, settings);
    },
    [backend, gpuBufferRef, strokeCompositeModeRef, strokeOpacityRef]
  );
  const prewarmLassoTexture = useCallback(
    async (texture: ToolTextureDefinition): Promise<void> => {
      if (backend !== 'gpu' || !gpuBufferRef.current) {
        throw new Error('Lasso Texture requires WebGPU');
      }
      await prewarmAccumulatorLassoTexture(gpuBufferRef.current, texture);
    },
    [backend, gpuBufferRef]
  );

  return { renderLassoTexture, prewarmLassoTexture };
}
