import type { TransformEntry } from '@/stores/history';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { documentTarget, requireDocumentRecovery } from '@/document/transactions';
import type { UseLayerHistoryNavigationParams as Runtime } from './types';

type Direction = 'undo' | 'redo';
export async function applyTransformHistory(
  entry: TransformEntry,
  direction: Direction,
  current: () => boolean,
  renderer: NonNullable<Runtime['layerRendererRef']['current']>,
  layers: Runtime['layers'],
  gpu: Runtime['applyGpuStrokeHistory'],
  selection: (direction: Direction, s: SelectionSnapshot) => void,
  dirty: Runtime['markLayerDirty'],
  render: (direction: Direction) => void,
  thumbnail: (direction: Direction, id: string) => void
) {
  const ids = entry.layers.map((l) => l.layerId),
    origin = documentTarget();
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !current() ||
    ids.some((id) => !layers.some((l) => l.id === id) || !renderer.getLayer(id))
  )
    return false;
  const undo = direction === 'undo',
    first = ids[0]!,
    only = entry.layers.filter((l) => l.gpuOnly);
  if (only.length && only.length !== ids.length) return false;
  const group =
    ids.length > 1 && only.length
      ? entry.layers.map((l) => ({
          layerId: l.layerId,
          entryId: l.gpuOnly ? (l.historyId ?? '') : '',
        }))
      : null;
  if (
    group &&
    (group.some((i) => !i.entryId) || new Set(group.map((i) => i.entryId)).size !== ids.length)
  )
    return false;
  const store = useSelectionStore.getState(),
    previous = store.createSnapshot(),
    snapshot = undo ? entry.selectionBefore : entry.selectionAfter;
  let gpuDone = false;
  const rollback: { id: string; image: ImageData }[] = [];
  try {
    if (entry.snapshotMode === 'gpu' && gpu && (group || ids.length === 1)) {
      gpuDone = group
        ? await gpu(entry.entryId, direction, first, group)
        : await gpu(entry.entryId, direction, first);
      if (!current()) {
        if (gpuDone && origin.docId === documentTarget().docId)
          requireDocumentRecovery(documentTarget());
        return false;
      }
    }
    if (!gpuDone) {
      if (only.length) return false;
      const prepared = entry.layers.map((l) => {
        const image = undo ? l.beforeImage : l.afterImage;
        if (!image) return null;
        // Current CPU entries own both sides. Only legacy one-sided entries need a read.
        const before = undo
          ? (l.afterImage ?? renderer.getLayerImageData(l.layerId))
          : l.beforeImage;
        if (!before || before.width !== image.width || before.height !== image.height) return null;
        return { l, image, before };
      });
      if (prepared.some((i) => !i) || !current()) return false;
      for (const item of prepared) {
        if (!item) throw Error('INCOMPLETE_TRANSFORM');
        rollback.push({ id: item.l.layerId, image: item.before });
        renderer.setLayerImageData(item.l.layerId, item.image);
      }
      dirty(ids);
    }
    if (snapshot) selection(direction, snapshot);
    render(direction);
    for (const id of ids) thumbnail(direction, id);
    if (undo) {
      if (snapshot) entry.selectionAfter = previous;
      entry.layers.forEach((l, i) => {
        if (!l.gpuOnly && rollback[i]) l.afterImage ??= rollback[i]!.image;
      });
    }
    return true;
  } catch (error) {
    if (current()) {
      if (gpuDone) requireDocumentRecovery(origin);
      try {
        for (const item of rollback.reverse()) renderer.setLayerImageData(item.id, item.image);
        if (rollback.length) dirty(ids);
        if (snapshot) store.applySnapshot(previous);
      } catch {
        requireDocumentRecovery(origin);
      }
    }
    throw error;
  }
}
