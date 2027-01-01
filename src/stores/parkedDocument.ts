import { onDocumentRetired } from './desktopWorkspaceState';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { useDocumentStore } from './document';
import { layerToLayerDataV2 } from './fileStoreUtils';
import { canParkCanvas, getCanvasLayerPng } from './fileCanvasExport';
import { getHistoryOwner } from './desktopWorkspaceState';

// One inactive raster snapshot. Its encoded bytes and the estimated decoded footprint
// have independent ceilings. Never reuse a path as the identity of an open session.
const limit = 32 * 1024 * 1024;
export type Parked = {
  project: ProjectDataV2;
  path: string | null;
  format: ReturnType<typeof useDocumentStore.getState>['fileFormat'];
  active: string | null;
  dirty: boolean;
  bytes: number;
};
let slot: { owner: number; value: Parked } | undefined;
onDocumentRetired(() => {
  slot = undefined;
});
export function parkedDocument() {
  if (slot?.owner !== getHistoryOwner()) slot = undefined;
  return slot?.value;
}
export function parkPrevious(value?: Parked) {
  slot = value && !value.dirty && value.path ? { owner: getHistoryOwner(), value } : undefined;
}
export async function capturePrevious(owns: () => boolean): Promise<Parked | undefined> {
  const doc = useDocumentStore.getState();
  if (
    !doc.layers.length ||
    !doc.width ||
    !doc.height ||
    doc.layers.length > 16 ||
    doc.layers.some((l) => l.type !== 'raster') ||
    doc.width * doc.height * 4 * doc.layers.length > limit ||
    !canParkCanvas()
  )
    return;
  const project: ProjectDataV2 = {
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    metadata: doc.metadata,
    layers: [],
  };
  let bytes = 0;
  for (const layer of doc.layers) {
    const png = await getCanvasLayerPng(layer.id, 'recovery');
    if (!owns()) return;
    if (!png?.bytes.length) throw Error('MISSING_PREVIOUS_LAYER');
    bytes += png.bytes.length;
    if (bytes > limit) return;
    project.layers.push(layerToLayerDataV2(layer, png.bytes.slice()));
  }
  return {
    project,
    path: doc.filePath,
    format: doc.fileFormat,
    active: doc.activeLayerId,
    dirty: doc.isDirty,
    bytes,
  };
}
