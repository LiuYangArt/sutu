import type { RefObject } from 'react';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { CanvasLayerPng } from '@/stores/fileCanvasExport';
import { consumeLastGpuLayerReadbackTileCount } from '@/stores/desktopWorkspaceMetrics';
import { encodeCanvasToPngBytes, encodeImageDataToPngBytesWithTiming } from '@/utils/pngEncode';
import { waitForCanvasEdits } from './layerOperations/canvasEditOrder';

export function createLayerPngReader({
  layerRendererRef,
  finalizeFloatingSelectionForReadback,
  exportGpuLayerImageData,
  syncGpuLayerToCpu,
}: {
  layerRendererRef: RefObject<LayerRenderer | null>;
  finalizeFloatingSelectionForReadback: () => Promise<void>;
  exportGpuLayerImageData?: (id: string, purpose?: 'recovery') => Promise<ImageData | null>;
  syncGpuLayerToCpu?: (id: string) => Promise<boolean>;
}) {
  return async (layerId: string, purpose?: 'recovery'): Promise<CanvasLayerPng | undefined> => {
    if (purpose !== 'recovery') await finalizeFloatingSelectionForReadback();
    else await waitForCanvasEdits(layerRendererRef);
    if (exportGpuLayerImageData) {
      try {
        const readbackStart = performance.now();
        const image = purpose
          ? await exportGpuLayerImageData(layerId, purpose)
          : await exportGpuLayerImageData(layerId);
        const gpuReadbackMs = Math.max(0, performance.now() - readbackStart);
        const allocatedTileCount = consumeLastGpuLayerReadbackTileCount(layerId);
        if (image) {
          const encoded = await encodeImageDataToPngBytesWithTiming(image);
          return encoded
            ? {
                bytes: encoded.bytes,
                source: 'gpu',
                timing: {
                  gpuReadbackMs,
                  imageBitmapMs: encoded.timing.imageBitmapMs,
                  pngEncodeMs: encoded.timing.pngEncodeMs,
                  allocatedTileCount,
                },
              }
            : undefined;
        }
      } catch (error) {
        if (purpose === 'recovery') throw error;
        console.warn('[M5] GPU layer bytes export failed, fallback to CPU path', error);
      }
    }

    const cpuStart = performance.now();
    await syncGpuLayerToCpu?.(layerId);
    if (!layerRendererRef.current) return undefined;
    const layer = layerRendererRef.current.getLayer(layerId);
    if (!layer) return undefined;
    const bytes = await encodeCanvasToPngBytes(layer.canvas);
    return bytes
      ? {
          bytes,
          source: 'cpu',
          timing: {
            gpuReadbackMs: 0,
            imageBitmapMs: 0,
            pngEncodeMs: Math.max(0, performance.now() - cpuStart),
            allocatedTileCount: 0,
          },
        }
      : undefined;
  };
}
