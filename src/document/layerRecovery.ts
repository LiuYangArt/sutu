import type { Rect } from './patch';
import { getCanvasEditCount } from '@/stores/canvasContentActivity';
import { invoke } from '@/platform/adapter';
import { useDocumentStore } from '@/stores/document';
import { setLastRecoverableCheckpointFingerprint } from '@/stores/desktopWorkspaceState';
import { enqueueDesktopPersistTask } from '@/stores/desktopPersistenceQueue';
import { documentTarget, sameDocument } from './transactions';

// Only follow a contiguous sequence of known edits over a durable base.
// Unrelated edits break the chain until the next complete autosave.
function snapshot() {
  const doc = useDocumentStore.getState();
  return {
    edits: getCanvasEditCount(),
    target: documentTarget(),
    layers: doc.layers,
    width: doc.width,
    height: doc.height,
  };
}
type Pixel = Rect & { layerId: string; rgba: number[] };
type Cursor = ReturnType<typeof snapshot> & {
  checkpointId: string;
  sequence: number;
  pixel?: Pixel;
};
function metadata(layers: Cursor['layers']) {
  return JSON.stringify(layers, (key, value) => (key === 'thumbnail' ? undefined : value));
}
export function beginPixelEdit(id: string, region: Rect) {
  const base = cursor;
  if (!base) return;
  const { pixel } = base;
  if (
    region.width * region.height > 65536 ||
    base.width * base.height > 16777216 ||
    (pixel &&
      (pixel.layerId !== id ||
        pixel.x !== region.x ||
        pixel.y !== region.y ||
        pixel.width !== region.width ||
        pixel.height !== region.height))
  ) {
    cursor = undefined;
    return;
  }
  const finish = beginLayerEdit();
  if (!finish) return;
  return (image: ImageData) => {
    if (cursor !== base || image.width !== region.width || image.height !== region.height) return;
    base.pixel = { layerId: id, ...region, rgba: Array.from(image.data) };
    finish([id]);
  };
}

let cursor: Cursor | undefined;
export function bindLayerCheckpoint(checkpointId: string | null) {
  cursor = checkpointId ? { ...snapshot(), checkpointId, sequence: 0 } : undefined;
}

export function beginLayerEdit() {
  const base = cursor;
  if (!base) return;
  const current = snapshot();
  if (
    !sameDocument(base.target) ||
    base.edits !== current.edits ||
    base.target.expectedRevision !== current.target.expectedRevision ||
    (current.layers !== base.layers && metadata(current.layers) !== metadata(base.layers)) ||
    current.width !== base.width ||
    current.height !== base.height
  ) {
    cursor = undefined;
    return;
  }
  return (ids?: string[]) => {
    if (cursor !== base || !sameDocument(base.target)) return;
    const next = snapshot();
    // A transient blend preview and its reversal must not produce a durable revision.
    if (!ids) {
      Object.assign(base, next);
      return;
    }
    const set = new Set(ids);
    const properties = next.layers
      .filter((l) => set.has(l.id))
      .map((l) => ({ layerId: l.id, opacity: l.opacity / 100, blendMode: l.blendMode }));
    if (properties.length !== set.size) {
      cursor = undefined;
      return;
    }
    const request = {
      schema: base.pixel ? 2 : 1,
      pixel: base.pixel,
      checkpointId: base.checkpointId,
      docId: base.target.docId,
      epoch: base.target.documentEpoch,
      expectedRevision: base.sequence,
      revision: base.sequence + 1,
      properties,
    };
    Object.assign(base, next, { sequence: request.revision });
    // An undo back to the base must not skip a later autosave while a redo image exists.
    setLastRecoverableCheckpointFingerprint(null);
    void enqueueDesktopPersistTask('layer-journal', async () => {
      // Already committed edits survive device loss. SQLite rejects a superseded base.
      const ack = await invoke<number>('append_layer_revision', { request });
      if (ack !== request.revision) throw Error('Unexpected recovery revision');
    }).catch((error) => {
      if (cursor === base) cursor = undefined;
      console.error('[Recovery] Layer journal failed; next save requires a full checkpoint', error);
    });
  };
}

let preview: ReturnType<typeof documentTarget> | undefined;
export function setLayerPreview(active: boolean) {
  preview = active ? documentTarget() : undefined;
}
export function layerPreviewActive() {
  return !!preview && sameDocument(preview);
}
