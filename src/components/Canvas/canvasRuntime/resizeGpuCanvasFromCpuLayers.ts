import type { GpuCanvasRenderer, GpuRenderableLayer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { syncLayerCanvasToGpu } from './syncLayerToGpu';

interface ResizeGpuCanvasFromCpuLayersParams {
  nextWidth: number;
  nextHeight: number;
  layerIds: string[];
  gpuRenderer: GpuCanvasRenderer | null;
  renderer: LayerRenderer | null;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
}

export function resizeGpuCanvasFromCpuLayers({
  nextWidth,
  nextHeight,
  layerIds,
  gpuRenderer,
  renderer,
  getVisibleGpuRenderableLayers,
}: ResizeGpuCanvasFromCpuLayersParams): void {
  if (!gpuRenderer || !renderer) return;
  const layerIdSet = new Set(layerIds);
  gpuRenderer.resize(nextWidth, nextHeight);
  gpuRenderer.releaseTransformSources();
  for (const layer of getVisibleGpuRenderableLayers()) {
    if (!layerIdSet.has(layer.id)) continue;
    const sourceLayer = renderer.getLayer(layer.id);
    if (!sourceLayer) continue;
    syncLayerCanvasToGpu(gpuRenderer, sourceLayer, layer.revision, layer.id);
  }
}
