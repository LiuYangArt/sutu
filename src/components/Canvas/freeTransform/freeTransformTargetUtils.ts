import { createSourceLease } from './transformSourceLease';
import type { Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';

export interface EditableTarget {
  id: string;
  lease?: import('./transformSourceLease').SourceLease;
  readOnly?: boolean;
  beforeImage: ImageData;
}

export function resolveEditableTargets(params: {
  lazy?: boolean;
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

  const editable = (id: string) => {
    const layer = layerById.get(id);
    return !!layer?.visible && !layer.locked && layer.type === 'raster';
  };
  const ids = [...new Set(candidateIds.filter(editable))];
  if (!ids.length && activeLayerId && editable(activeLayerId)) ids.push(activeLayerId);
  if (ids.length && params.lazy && ids.every((id) => renderer.getLayer(id))) {
    return ids.map((id) => {
      const layer = renderer.getLayer(id);
      let before: ImageData | null = null;
      return {
        id,
        lease: createSourceLease(id, renderer),
        readOnly: true,
        get beforeImage() {
          if (before) return before;
          if (layer !== renderer.getLayer(id)) throw new Error('Transform layer replaced');
          before = renderer.getLayerImageData(id);
          if (!before) throw new Error('Transform original unavailable');
          return before;
        },
      };
    });
  }
  const targets: EditableTarget[] = [];
  for (const id of ids) {
    const beforeImage = renderer.getLayerImageData(id);
    if (beforeImage) targets.push({ id, beforeImage });
  }
  return targets;
}
