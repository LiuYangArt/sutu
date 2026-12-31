import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { useDocumentStore } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';

export class StaleTransformSource extends Error {}

// Capture renderer identity as well as the document content counter. A layer ID can be reused.
export function createSourceLease(id: string, renderer: LayerRenderer) {
  const layer = renderer.getLayer(id);
  let version = getLayerContentVersion(id);
  let prepared = false;
  const ownsPixels = () =>
    !!layer &&
    renderer.getLayer(id) === layer &&
    (!prepared || getLayerContentVersion(id) === version);
  return {
    ownsPixels,
    current() {
      const target = useDocumentStore.getState().layers.find((candidate) => candidate.id === id);
      return ownsPixels() && !!target?.visible && !target.locked && target.type === 'raster';
    },
    acceptOwnWrite() {
      prepared = true;
      version = getLayerContentVersion(id);
    },
  };
}
export type SourceLease = ReturnType<typeof createSourceLease>;
