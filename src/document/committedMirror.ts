import { tileChanges } from '@/stores/tileChanges';
import { documentTarget, documentWriteState, sameDocument } from './transactions';

// Delta log of observed committed versions, not a history of intermediate previews.
type Version = ReturnType<typeof documentTarget>;
interface LayerView {
  id: string;
  contentVersion: number | null;
}
type View = { layers: LayerView[]; selectionRevision: number; revision: number; target: Version };
export function committedMirror<T extends View>() {
  let last: T | undefined,
    sequence = 0;
  const events: {
    schemaVersion: 1;
    docId: string;
    contentVersion: number;
    changes: { layerId: string; pixels: ReturnType<typeof tileChanges> | { kind: 'removed' } }[];
    sequence: number;
    revision: number;
    layerIds: string[];
    selectionRevision: number;
  }[] = [];
  function reset() {
    last = undefined;
    events.length = 0;
  }
  function publish(view: T) {
    if (last && !sameDocument(last.target)) reset();
    if (JSON.stringify(view) !== JSON.stringify(last)) {
      const previous = new Map(last?.layers.map((l) => [l.id, JSON.stringify(l)]));
      const changed = view.layers
        .filter(
          (l, index) => last?.layers[index]?.id !== l.id || previous.get(l.id) !== JSON.stringify(l)
        )
        .map((l) => l.id);
      for (const l of view.layers) previous.delete(l.id);
      const before = new Map(last?.layers.map((l) => [l.id, l.contentVersion]));
      const touched = new Set(changed);
      let remaining = 512;
      const deltas = view.layers
        .filter((l) => touched.has(l.id))
        .map((l) => {
          const pixels = tileChanges(l.id, before.get(l.id), l.contentVersion);
          if (pixels.kind === 'tiles' && (remaining -= pixels.tiles.length) < 0)
            return { layerId: l.id, pixels: { kind: 'full' as const } };
          return { layerId: l.id, pixels };
        });
      events.push({
        schemaVersion: 1,
        docId: view.target.docId,
        contentVersion: view.target.contentVersion,
        changes: [
          ...deltas,
          ...[...previous.keys()].map((layerId) => ({
            layerId,
            pixels: { kind: 'removed' as const },
          })),
        ],
        sequence: ++sequence,
        revision: view.revision,
        selectionRevision: view.selectionRevision,
        layerIds: [...changed, ...previous.keys()],
      });
      if (events.length > 64) events.shift();
      last = structuredClone(view);
    }
    return { ...view, sequence, cached: false };
  }
  function read() {
    const state = documentWriteState();
    if (
      !last ||
      !sameDocument(last.target) ||
      state === 'closing' ||
      state === 'recovery' ||
      last.revision !== documentTarget().expectedRevision
    )
      throw Error('BUSY');
    return {
      ...structuredClone(last),
      sequence,
      cached: true,
      writeState: state === 'idle' ? 'preview' : state,
    };
  }
  function since(cursor: unknown) {
    if (
      typeof cursor !== 'number' ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      cursor > sequence
    )
      throw Error('INVALID_CURSOR');
    if (!last || !sameDocument(last.target) || cursor < (events[0]?.sequence ?? 1) - 1)
      throw Error('RESYNC_REQUIRED');
    return { sequence, events: structuredClone(events.filter((e) => e.sequence > cursor)) };
  }
  return { read, publish, since, reset };
}
