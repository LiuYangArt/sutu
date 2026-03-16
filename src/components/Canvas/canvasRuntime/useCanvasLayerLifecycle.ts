import { useEffect, type MutableRefObject, type RefObject } from 'react';
import type { Layer } from '@/stores/document';
import { LayerRenderer } from '@/utils/layerRenderer';

interface UseCanvasLayerLifecycleParams {
  layers: Layer[];
  width: number;
  height: number;
  activeLayerId: string | null;
  gpuDisplayActive: boolean;
  backgroundFillColor: string;
  initDocument: (params: { width: number; height: number; dpi: number }) => void;
  consumePendingHistoryLayerAdd: (layerId: string) => boolean;
  pushAddLayer: (layerId: string, layer: Layer, layerIndex: number) => void;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: MutableRefObject<LayerRenderer | null>;
  historyInitializedRef: MutableRefObject<boolean>;
  compositeAndRender: () => void;
  updateThumbnail: (layerId: string) => void;
}

export function useCanvasLayerLifecycle({
  layers,
  width,
  height,
  activeLayerId,
  gpuDisplayActive,
  backgroundFillColor,
  initDocument,
  consumePendingHistoryLayerAdd,
  pushAddLayer,
  canvasRef,
  layerRendererRef,
  historyInitializedRef,
  compositeAndRender,
  updateThumbnail,
}: UseCanvasLayerLifecycleParams): void {
  useEffect(() => {
    if (layers.length === 0) {
      initDocument({ width, height, dpi: 72 });
    }
  }, [height, initDocument, layers.length, width]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!layerRendererRef.current) {
      layerRendererRef.current = new LayerRenderer(width, height);
    } else {
      const renderer = layerRendererRef.current;
      const compositeCanvas = renderer.getCompositeCanvas();
      if (compositeCanvas.width !== width || compositeCanvas.height !== height) {
        renderer.resize(width, height);
      }
    }
    const renderer = layerRendererRef.current;
    const existingIds = new Set(renderer.getLayerIds());
    const documentIds = new Set(layers.map((layer) => layer.id));

    for (const id of existingIds) {
      if (!documentIds.has(id)) {
        renderer.removeLayer(id);
      }
    }

    for (const layer of layers) {
      if (!existingIds.has(layer.id)) {
        renderer.createLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          fillColor: layer.isBackground ? backgroundFillColor : undefined,
          isBackground: layer.isBackground,
        });
        updateThumbnail(layer.id);
        if (consumePendingHistoryLayerAdd(layer.id)) {
          const layerIndex = layers.findIndex((item) => item.id === layer.id);
          pushAddLayer(layer.id, layer, layerIndex);
        }
      } else {
        renderer.updateLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          isBackground: layer.isBackground,
        });
      }
    }

    renderer.setLayerOrder(layers.map((layer) => layer.id));
    compositeAndRender();
    if (activeLayerId && !historyInitializedRef.current) {
      historyInitializedRef.current = true;
    }
  }, [
    activeLayerId,
    backgroundFillColor,
    canvasRef,
    compositeAndRender,
    consumePendingHistoryLayerAdd,
    height,
    historyInitializedRef,
    layerRendererRef,
    layers,
    pushAddLayer,
    updateThumbnail,
    width,
  ]);

  useEffect(() => {
    compositeAndRender();
  }, [compositeAndRender, layers]);

  useEffect(() => {
    compositeAndRender();
  }, [compositeAndRender, gpuDisplayActive]);
}
