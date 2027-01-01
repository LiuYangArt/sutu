import { invoke } from '@/platform/adapter';
import type { WorkspaceRecoveryPayload } from '@/platform/workspace/types';
import { toUint8Array } from '@/platform/formats/types';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import { useDocumentStore } from '@/stores/document';
import { documentTarget, sameDocument } from './transactions';

type UndoTile = {
  checkpointId: string;
  schema: number;
  revision: number;
  clearBefore: number[];
  pixel: { layerId: string; x: number; y: number; width: number; height: number; rgba: number[] };
};
export async function prepareClearUndo({ project, checkpointId }: WorkspaceRecoveryPayload) {
  const { width, height } = project;
  if (width * height > 65536 || !globalThis.createImageBitmap) return;
  try {
    const record = await invoke<UndoTile | null>('load_clear_undo', { checkpointId });
    if (
      !record ||
      record.schema !== 3 ||
      record.checkpointId !== checkpointId ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 1
    )
      return;
    const { pixel, clearBefore } = record;
    if (
      !pixel ||
      pixel.x !== 0 ||
      pixel.y !== 0 ||
      pixel.width !== width ||
      pixel.height !== height ||
      pixel.rgba.length !== width * height * 4 ||
      clearBefore.length !== pixel.rgba.length
    )
      return;
    const layer = project.layers.find((l) => l.id === pixel.layerId);
    if (!layer?.layerPngBytes || layer.type !== 'raster') return;
    const bytes = toUint8Array(layer.layerPngBytes);
    if (!bytes) return;
    const bitmap = await createImageBitmap(
      new Blob([Uint8Array.from(bytes)], { type: 'image/png' })
    );
    try {
      if (bitmap.width !== width || bitmap.height !== height) return;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(bitmap, 0, 0);
      const live = ctx.getImageData(0, 0, width, height);
      if (live.data.some((v, i) => v !== pixel.rgba[i])) return;
    } finally {
      bitmap.close();
    }
    const before = new ImageData(Uint8ClampedArray.from(clearBefore), width, height);
    return (owner: ReturnType<typeof documentTarget>) => {
      const doc = useDocumentStore.getState(),
        h = useHistoryStore.getState();
      if (
        !sameDocument(owner) ||
        documentTarget().expectedRevision !== 0 ||
        doc.width !== width ||
        doc.height !== height ||
        !doc.layers.some((l) => l.id === layer.id) ||
        h.undoStack.length ||
        h.redoStack.length
      )
        return;
      h.pushStroke({
        entryId: createHistoryEntryId('clear-layer'),
        layerId: layer.id,
        snapshotMode: 'cpu',
        beforeImage: before,
        transferBeforeImage: true,
      });
    };
  } catch (error) {
    console.warn('[Recovery] Skipping unavailable clear history', error);
    return;
  }
}
