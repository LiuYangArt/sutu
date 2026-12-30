import { useCallback, type MutableRefObject, type RefObject } from 'react';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { Rect } from '@/utils/strokeBuffer';
import type { GpuCanvasRenderer, GpuGradientRenderParams, GpuRenderableLayer } from '@/gpu';
import type { ApplyGradientToActiveLayerParams } from '../useLayerOperations';
import { syncLayerCanvasToGpu } from './syncLayerToGpu';
import type { GradientPreviewPayload } from '../useGradientTool';
import type { TilingPreviewLayout } from '../tilingPreview';
import { drawGradientGuideOverlay, type CompositeRenderOptions } from './shared';

export interface ActiveGpuGradientPreview {
  layerId: string;
  gradientParams: ApplyGradientToActiveLayerParams;
  dirtyRect: Rect | null;
}

export function toGpuGradientRenderParams(
  gradientParams: ApplyGradientToActiveLayerParams,
  dirtyRect: Rect | null
): GpuGradientRenderParams {
  return {
    shape: gradientParams.shape,
    colorStops: gradientParams.colorStops,
    opacityStops: gradientParams.opacityStops,
    blendMode: gradientParams.blendMode,
    opacity: gradientParams.opacity,
    reverse: gradientParams.reverse,
    dither: gradientParams.dither,
    transparency: gradientParams.transparency,
    foregroundColor: gradientParams.foregroundColor,
    backgroundColor: gradientParams.backgroundColor,
    start: gradientParams.start,
    end: gradientParams.end,
    dirtyRect,
  };
}

interface UseCanvasGradientRuntimeParams {
  width: number;
  height: number;
  displayScale: number;
  gpuDisplayActive: boolean;
  gradientPreviewCanvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  activeGpuGradientPreviewRef?: MutableRefObject<ActiveGpuGradientPreview | null>;
  hasPendingGpuCpuSyncTiles?: (layerId: string) => boolean;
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
  activeGpuGradientPreviewRef,
  hasPendingGpuCpuSyncTiles,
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
    (payload: ActiveGpuGradientPreview) => {
      if (!gpuDisplayActive) return;
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;
      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        if (hasPendingGpuCpuSyncTiles?.(visibleLayer.id)) continue;
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        syncLayerCanvasToGpu(gpuRenderer, layer, visibleLayer.revision, visibleLayer.id);
      }
      gpuRenderer.renderLayerStackFrameWithGradientPreview({
        layers: visibleGpuLayers,
        activeLayerId: payload.layerId,
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        tilingPreviewLayout,
        gradient: toGpuGradientRenderParams(payload.gradientParams, payload.dirtyRect),
      });
      if (activeGpuGradientPreviewRef) {
        activeGpuGradientPreviewRef.current = payload;
      }
    },
    [
      activeGpuGradientPreviewRef,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      hasPendingGpuCpuSyncTiles,
      layerRendererRef,
      resolveGpuTilingPreviewEnabled,
      tilingPreviewLayout,
    ]
  );

  const clearGpuGradientPreview = useCallback(() => {
    if (activeGpuGradientPreviewRef) {
      activeGpuGradientPreviewRef.current = null;
    }
    if (!gpuDisplayActive) return;
    compositeAndRender();
  }, [activeGpuGradientPreviewRef, compositeAndRender, gpuDisplayActive]);

  return {
    clearGradientPreview,
    renderGradientPreview,
    renderGpuGradientPreview,
    clearGpuGradientPreview,
  };
}
