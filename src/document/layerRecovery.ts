import { checkpointScheduler } from './checkpointRetry';
import type { Rect } from './patch';
import { getCanvasEditCount } from '@/stores/canvasContentActivity';
import { invoke } from '@/platform/adapter';
import { useDocumentStore } from '@/stores/document';
import { setLastRecoverableCheckpointFingerprint } from '@/stores/desktopWorkspaceState';
import { enqueueDesktopPersistTask } from '@/stores/desktopPersistenceQueue';
import { documentTarget, sameDocument } from './transactions';

let recovery: ReturnType<typeof checkpointScheduler> | undefined;
export function registerRecoveryCheckpoint(save: () => Promise<boolean>, exhausted?: () => void) {
  recovery?.cancel();
  recovery = checkpointScheduler(save, exhausted);
}
export function requestRecoveryCheckpoint() {
  cursor = undefined;
  setLastRecoverableCheckpointFingerprint(null);
  recovery?.schedule();
}
export function retryBackgroundCheckpoint() {
  recovery?.schedule(true);
}
export async function waitForRecoveryCheckpoint() {
  await recovery?.wait();
}
// Only follow a contiguous sequence of known edits over a durable base.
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
  clearBefore?: number[];
  footprints: Map<string, { id: string; pixels: number }>;
};
function metadata(layers: Cursor['layers']) {
  return JSON.stringify(layers, (key, value) => (key === 'thumbnail' ? undefined : value));
}
export function beginPixelEdit(id: string, region: Rect, clearBefore?: ImageData) {
  const base = cursor;
  if (!base) return;
  if (
    region.width * region.height > 65536 ||
    base.width * base.height > 67108864 ||
    Math.max(base.width, base.height) > 8192
  ) {
    return requestRecoveryCheckpoint;
  }
  const key = JSON.stringify([id, region.x, region.y, region.width, region.height]);
  const footprints = new Map(base.footprints);
  footprints.set(key, { id, pixels: region.width * region.height });
  const entries = [...footprints.values()];
  if (
    entries.length > 8 ||
    new Set(entries.map((e) => e.id)).size > 4 ||
    entries.reduce((n, e) => n + e.pixels, 0) > 65536
  )
    return requestRecoveryCheckpoint;
  const finish = beginLayerEdit();
  if (!finish) return;
  return (image: ImageData) => {
    if (cursor !== base || image.width !== region.width || image.height !== region.height) return;
    base.footprints = footprints;
    base.clearBefore = clearBefore ? Array.from(clearBefore.data) : undefined;
    base.pixel = { layerId: id, ...region, rgba: Array.from(image.data) };
    finish([id]);
  };
}

let cursor: Cursor | undefined;
let durable: { docId: string; id: string } | undefined;
export function recoveryCheckpointFor(docId: string) {
  return durable?.docId === docId ? durable.id : null;
}
export function bindLayerCheckpoint(checkpointId: string | null) {
  durable = checkpointId ? { docId: documentTarget().docId, id: checkpointId } : undefined;
  recovery?.cancel();
  cursor = checkpointId
    ? { ...snapshot(), checkpointId, footprints: new Map(), sequence: 0 }
    : undefined;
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
      schema: base.pixel ? 3 : 1,
      pixel: base.pixel,
      clearBefore: base.clearBefore,
      checkpointId: base.checkpointId,
      docId: base.target.docId,
      epoch: base.target.documentEpoch,
      expectedRevision: base.sequence,
      revision: base.sequence + 1,
      properties,
    };
    base.clearBefore = undefined;
    Object.assign(base, next, { sequence: request.revision });
    // An undo back to the base must not skip a later autosave while a redo image exists.
    setLastRecoverableCheckpointFingerprint(null);
    void enqueueDesktopPersistTask('layer-journal', async () => {
      // Already committed edits survive device loss. SQLite rejects a superseded base.
      const ack = await invoke<number>('append_layer_revision', { request });
      if (ack !== request.revision) throw Error('Unexpected recovery revision');
    }).catch((error) => {
      if (cursor === base && sameDocument(base.target)) requestRecoveryCheckpoint();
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
