import { useCallback, type RefObject } from 'react';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { Rect } from '@/utils/strokeBuffer';
import type { GpuCanvasRenderer, GpuRenderableLayer } from '@/gpu';
import type { ApplyGradientToActiveLayerParams } from '../useLayerOperations';
import { syncLayerCanvasToGpu } from './syncLayerToGpu';
import type { GradientPreviewPayload } from '../useGradientTool';
import type { TilingPreviewLayout } from '../tilingPreview';
import { drawGradientGuideOverlay, type CompositeRenderOptions } from './shared';

interface UseCanvasGradientRuntimeParams {
  width: number;
  height: number;
  displayScale: number;
  gpuDisplayActive: boolean;
  gradientPreviewCanvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: () => boolean;
  tilingPreviewLayout: TilingPreviewLayout;
  compositeAndRender: (options?: CompositeRenderOptions) => void;
}

export function useCanvasGradientRuntime({
  width,
  height,
  displayScale,
  gpuDisplayActive,
  gradientPreviewCanvasRef,
  layerRendererRef,
  gpuRendererRef,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  tilingPreviewLayout,
  compositeAndRender,
}: UseCanvasGradientRuntimeParams) {
  const clearGradientPreview = useCallback(() => {
    const overlay = gradientPreviewCanvasRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
  }, [gradientPreviewCanvasRef, height, width]);

  const renderGradientPreview = useCallback(
    (payload: GradientPreviewPayload) => {
      const overlay = gradientPreviewCanvasRef.current;
      if (!overlay) return;
      const ctx = overlay.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      if (payload.previewLayerCanvas) {
        const renderer = layerRendererRef.current;
        if (renderer) {
          const compositePreview = renderer.composite(undefined, undefined, {
            activeLayerId: payload.layerId,
            canvas: payload.previewLayerCanvas,
          });
          ctx.drawImage(compositePreview, 0, 0);
        }
      }
      const guide = payload.guide;
      if (!guide) return;
      drawGradientGuideOverlay(ctx, guide, displayScale);
    },
    [displayScale, gradientPreviewCanvasRef, height, layerRendererRef, width]
  );

  const renderGpuGradientPreview = useCallback(
    (payload: {
      layerId: string;
      gradientParams: ApplyGradientToActiveLayerParams;
      dirtyRect: Rect | null;
    }) => {
      if (!gpuDisplayActive) return;
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;
      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        syncLayerCanvasToGpu(gpuRenderer, layer, visibleLayer.revision, visibleLayer.id);
      }
      gpuRenderer.renderLayerStackFrameWithGradientPreview({
        layers: visibleGpuLayers,
        activeLayerId: payload.layerId,
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        tilingPreviewLayout,
        gradient: {
          shape: payload.gradientParams.shape,
          colorStops: payload.gradientParams.colorStops,
          opacityStops: payload.gradientParams.opacityStops,
          blendMode: payload.gradientParams.blendMode,
          opacity: payload.gradientParams.opacity,
          reverse: payload.gradientParams.reverse,
          dither: payload.gradientParams.dither,
          transparency: payload.gradientParams.transparency,
          foregroundColor: payload.gradientParams.foregroundColor,
          backgroundColor: payload.gradientParams.backgroundColor,
          start: payload.gradientParams.start,
          end: payload.gradientParams.end,
          dirtyRect: payload.dirtyRect,
        },
      });
    },
    [
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      layerRendererRef,
      resolveGpuTilingPreviewEnabled,
      tilingPreviewLayout,
    ]
  );

  const clearGpuGradientPreview = useCallback(() => {
    if (!gpuDisplayActive) return;
    compositeAndRender();
  }, [compositeAndRender, gpuDisplayActive]);

  return {
    clearGradientPreview,
    renderGradientPreview,
    renderGpuGradientPreview,
    clearGpuGradientPreview,
  };
}
