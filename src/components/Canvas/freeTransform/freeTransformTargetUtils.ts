import type { Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';

export interface EditableTarget {
  id: string;
  beforeImage: ImageData;
}

export function resolveEditableTargets(params: {
  layers: Layer[];
  selectedLayerIds: string[];
  activeLayerId: string | null;
  renderer: LayerRenderer | null;
}): EditableTarget[] {
  const { layers, selectedLayerIds, activeLayerId, renderer } = params;
  if (!renderer) return [];

  const layerById = new Map(layers.map((layer) => [layer.id, layer]));
  const candidateIds =
    selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : [];

  const targets: EditableTarget[] = [];
  for (const id of candidateIds) {
    const layer = layerById.get(id);
    if (!layer || !layer.visible || layer.locked || layer.type !== 'raster') continue;
    const beforeImage = renderer.getLayerImageData(id);
    if (!beforeImage) continue;
    targets.push({ id, beforeImage });
  }

  if (targets.length <= 0 && activeLayerId) {
    const layer = layerById.get(activeLayerId);
    if (layer && layer.visible && !layer.locked && layer.type === 'raster') {
      const beforeImage = renderer.getLayerImageData(activeLayerId);
      if (beforeImage) {
        targets.push({ id: activeLayerId, beforeImage });
      }
    }
  }

  return targets;
}
