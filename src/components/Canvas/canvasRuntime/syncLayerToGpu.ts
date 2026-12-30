import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerCanvas } from '@/utils/layerRenderer';

/**
 * Returns true if the layer has no allocated CPU 2D canvas and no pending
 * solid fill color (i.e. it is guaranteed completely transparent on CPU).
 */
export function isUnallocatedTransparentLayer(layer: LayerCanvas | null | undefined): boolean {
  if (!layer) return false;
  if (typeof layer.hasAllocatedCanvas === 'function' && !layer.hasAllocatedCanvas()) {
    const fillColor = layer.getPendingFillColor?.() ?? null;
    return !fillColor;
  }
  return false;
}

/**
 * Returns the layer's CPU 2D canvas only when it has actual CPU pixel content
 * (already allocated or pending a solid fill color), avoiding unnecessary
 * full-document 2D canvas allocation for untouched transparent layers.
 */
export function getAllocatedOrFilledLayerCanvas(
  layer: LayerCanvas | null | undefined
): HTMLCanvasElement | null {
  if (!layer || isUnallocatedTransparentLayer(layer)) {
    return null;
  }
  return layer.canvas;
}

/**
 * Synchronizes a LayerRenderer layer to GpuCanvasRenderer without instantiating
 * a full-document 2D <canvas> for untouched transparent layers.
 */
export function syncLayerCanvasToGpu(
  gpuRenderer: Pick<GpuCanvasRenderer, 'syncLayerFromCanvas'> &
    Partial<Pick<GpuCanvasRenderer, 'syncEmptyLayer'>>,
  layer: LayerCanvas,
  revision: number,
  layerId: string = layer.id
): void {
  if (isUnallocatedTransparentLayer(layer) && typeof gpuRenderer.syncEmptyLayer === 'function') {
    gpuRenderer.syncEmptyLayer(layerId, revision);
    return;
  }
  gpuRenderer.syncLayerFromCanvas(layerId, layer.canvas, revision);
}
