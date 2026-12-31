import { documentNeedsRecovery, documentTarget, sameDocument } from './transactions';
import { useDocumentStore } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';

let mounted: { current: LayerRenderer | null } | undefined;
export function registerRescueSurface(surface: NonNullable<typeof mounted>) {
  mounted = surface;
  return () => {
    if (mounted === surface) mounted = undefined;
  };
}

// Salvage only. A CPU layer may lag behind GPU writes, including partially synced strokes.
export async function rescueCpuLayer(owner: ReturnType<typeof documentTarget>, id: string) {
  const renderer = mounted?.current;
  const layer = renderer?.getLayer(id);
  const valid = () =>
    documentNeedsRecovery() &&
    sameDocument(owner) &&
    mounted?.current === renderer &&
    renderer?.getLayer(id) === layer &&
    useDocumentStore.getState().layers.some((l) => l.id === id && l.type === 'raster');
  if (!layer || !valid()) throw Error('NO_CPU_LAYER');
  const blob = await new Promise<Blob | null>((resolve) =>
    layer.canvas.toBlob(resolve, 'image/png')
  );
  if (!blob || blob.type !== 'image/png' || !valid()) throw Error('CPU_COPY_UNAVAILABLE');
  return blob;
}
