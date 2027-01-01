import { getHistoryOwner } from '@/stores/desktopWorkspaceState';
import { generateLayerId, useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore, type StackEntry, type StackState } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { toNativeImageData } from '@/stores/compactSelectionMask';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { documentTarget, prepareWrite, sameDocument } from '@/document/transactions';
import { requestRecoveryCheckpoint, layerPreviewActive } from '@/document/layerRecovery';
import type { StackAction as PublicAction } from '@/document/stackActions';
import { getDuplicateSelectionMask } from './shared';
import { orderCanvasEdit, selectionCommitInProgress } from './canvasEditOrder';
import type { UseLayerOperationsParams } from './types';

type StackAction =
  | PublicAction
  | { type: 'layer.import'; id: string; name: string; pixels: ImageData; x: number; y: number };
type Runtime = Pick<
  UseLayerOperationsParams,
  | 'layerRendererRef'
  | 'hasPendingGpuCpuSyncTiles'
  | 'syncGpuLayerForHistory'
  | 'clearRuntime'
  | 'markLayerDirty'
  | 'compositeAndRender'
  | 'onBeforeCanvasMutation'
> & { updateThumbnail: (id: string) => void };
type Direction = 'undo' | 'redo';
type Doc = ReturnType<typeof useDocumentStore.getState>;
function state(doc: Doc): StackState {
  return {
    order: doc.layers.map((l) => l.id),
    activeLayerId: doc.activeLayerId,
    selectedLayerIds: [...doc.selectedLayerIds],
    layerSelectionAnchorId: doc.layerSelectionAnchorId,
  };
}
function selected(order: string[], id: string | null): StackState {
  return { order, activeLayerId: id, selectedLayerIds: id ? [id] : [], layerSelectionAnchorId: id };
}
function prepareEntry(doc: Doc, action: StackAction, epoch: number): StackEntry | null {
  const before = state(doc);
  const entry: StackEntry = {
    type: 'layerStack',
    operation: action.type,
    before,
    after: before,
    changed: [],
    timestamp: Date.now(),
    epoch,
  };
  const order = before.order.slice();
  if (new Set(order).size !== order.length) return null;
  if (
    action.type === 'layer.import' ||
    action.type === 'layer.create' ||
    action.type === 'layer.duplicate'
  ) {
    const id = action.type === 'layer.import' ? action.id : generateLayerId();
    let meta: Layer;
    if (action.type === 'layer.create' || action.type === 'layer.import') {
      if (!action.name.trim()) return null;
      meta = {
        id,
        name: action.name,
        visible: true,
        locked: false,
        type: 'raster',
        opacity: 100,
        blendMode: 'normal',
      };
    } else {
      const source = doc.layers.find((l) => l.id === action.id);
      if (!source || source.type !== 'raster') return null;
      meta = { ...source, id, name: source.name + ' copy', isBackground: false };
    }
    if (action.type === 'layer.import') {
      if (
        order.includes(id) ||
        ![action.x, action.y].every(Number.isSafeInteger) ||
        action.x < 0 ||
        action.y < 0 ||
        action.x + action.pixels.width > doc.width ||
        action.y + action.pixels.height > doc.height
      )
        return null;
      order.push(id);
      entry.changed = [{ meta, pixels: action.pixels, x: action.x, y: action.y }];
    } else {
      order.splice(doc.activeLayerId ? order.indexOf(doc.activeLayerId) + 1 : order.length, 0, id);
      entry.changed = [{ meta }];
    }
    entry.after = selected(order, id);
    return entry;
  }
  const ids = new Set(action.ids);
  if (!ids.size || action.ids.some((id) => !order.includes(id))) return null;
  if (action.type === 'layer.delete') {
    const removed = doc.layers.filter((l) => ids.has(l.id) && !l.locked && !l.isBackground);
    if (!removed.length || removed.length === order.length) return null;
    const deleted = new Set(removed.map((l) => l.id));
    const remaining = order.filter((id) => !deleted.has(id));
    const first = order.findIndex((id) => deleted.has(id));
    const active = before.activeLayerId;
    entry.after = selected(
      remaining,
      active && !deleted.has(active)
        ? active
        : (remaining[Math.min(first, remaining.length - 1)] ?? null)
    );
    entry.changed = removed.map((meta) => ({ meta }));
  } else {
    const moving = order.filter((id) => ids.has(id)),
      remaining = order.filter((id) => !ids.has(id));
    const to = action.to;
    if (!Number.isInteger(to) || to < 0 || to > order.length) return null;
    if (
      moving.length > 1 &&
      to >= order.indexOf(moving[0]!) &&
      to <= order.indexOf(moving[moving.length - 1]!) + 1
    )
      return null;
    remaining.splice(
      moving.length === 1 ? to : order.slice(0, to).filter((id) => !ids.has(id)).length,
      0,
      ...moving
    );
    if (remaining.every((id, i) => order[i] === id)) return null;
    entry.after = { ...before, order: remaining };
  }
  return entry;
}
function execute(
  runtime: Runtime,
  action?: StackAction,
  replay?: { entry: StackEntry; direction: Direction }
) {
  const renderer = runtime.layerRendererRef.current;
  if (!renderer) return Promise.resolve(false);
  const origin = documentTarget(),
    doc = useDocumentStore.getState(),
    selection = useSelectionStore.getState();
  const history = useHistoryStore.getState();
  const entry = replay?.entry ?? (action ? prepareEntry(doc, action, getHistoryOwner()) : null);
  if (!entry || entry.epoch !== getHistoryOwner()) return Promise.resolve(false);
  const undo = replay?.direction === 'undo';
  const from = undo ? entry.after : entry.before;
  const to = undo ? entry.before : entry.after;
  if (
    from.order.length !== doc.layers.length ||
    from.order.some((id, i) => doc.layers[i]?.id !== id)
  )
    return Promise.resolve(false);
  const target = {
    ...origin,
    layerId: doc.activeLayerId ?? '',
    selectionGeneration: selection.selectionMaskBuildId,
    expectedSelectionRevision: selection.selectionMaskRevision,
  };
  const sources =
    action?.type === 'layer.duplicate'
      ? [action.id]
      : action?.type === 'layer.delete'
        ? entry.changed.map((l) => l.meta.id)
        : [];
  const refs = sources.map((id) => renderer.getLayer(id));
  const validate = () => {
    const d = useDocumentStore.getState(),
      s = useSelectionStore.getState(),
      h = useHistoryStore.getState();
    return (
      runtime.layerRendererRef.current === renderer &&
      d.layers === doc.layers &&
      d.activeLayerId === doc.activeLayerId &&
      d.selectedLayerIds === doc.selectedLayerIds &&
      d.width === doc.width &&
      d.height === doc.height &&
      !d.layerSwitchLockedLayerId &&
      s.revision === selection.revision &&
      s.selectionMaskBuildId === selection.selectionMaskBuildId &&
      s.selectionMask === selection.selectionMask &&
      h.undoStack === history.undoStack &&
      h.redoStack === history.redoStack &&
      !selectionCommitInProgress() &&
      !floatingEditSessionStore.hasActive() &&
      !layerPreviewActive() &&
      !runtime.clearRuntime?.busy() &&
      sources.every((id, i) => refs[i] && renderer.getLayer(id) === refs[i])
    );
  };
  const work = async () => {
    const tx = prepareWrite(target, validate);
    if (!tx) return false;
    try {
      for (const [i, id] of sources.entries()) {
        await runtime.syncGpuLayerForHistory?.(id);
        if (!tx.valid() || runtime.hasPendingGpuCpuSyncTiles?.(id)) return false;
        // A lazy, transparent source can be reconstructed without allocating a full RGBA buffer.
        const source = refs[i];
        if (source?.hasAllocatedCanvas?.() === false && !source.getPendingFillColor?.()) continue;
        const pixels = renderer.getLayerImageData(id);
        if (!pixels) return false;
        if (action?.type === 'layer.duplicate' && action.selectionOnly && selection.hasSelection) {
          const mask = getDuplicateSelectionMask(true, doc.width, doc.height);
          if (!mask) return false;
          const alpha = toNativeImageData(mask);
          if (alpha.width !== pixels.width || alpha.height !== pixels.height) return false;
          for (let j = 3; j < pixels.data.length; j += 4)
            pixels.data[j] = Math.round((pixels.data[j]! * alpha.data[j]!) / 255);
        }
        entry.changed[i]!.pixels = pixels;
      }
      const lookup = new Map(doc.layers.map((l) => [l.id, l]));
      for (const c of entry.changed) if (!lookup.has(c.meta.id)) lookup.set(c.meta.id, c.meta);
      const layers = to.order.map((id) => lookup.get(id)!);
      if (layers.some((l) => !l)) return false;
      const add = entry.changed.filter((c) => !from.order.includes(c.meta.id));
      const remove = entry.changed.filter((c) => !to.order.includes(c.meta.id));
      const install = (c: StackEntry['changed'][number]) => {
        renderer.createLayer(c.meta.id, c.meta);
        if (c.pixels) renderer.setLayerImageData(c.meta.id, c.pixels, c.x ?? 0, c.y ?? 0);
      };
      const ok = tx.commit(() => {
        try {
          for (const c of add) install(c);
          for (const c of remove) renderer.removeLayer(c.meta.id);
          renderer.setLayerOrder(to.order.slice());
          useDocumentStore.setState({
            layers,
            activeLayerId: to.activeLayerId,
            selectedLayerIds: [...to.selectedLayerIds],
            layerSelectionAnchorId: to.layerSelectionAnchorId,
            isDirty: true,
          });
          if (replay) {
            if (history[replay.direction]() !== entry) throw Error('STALE_HISTORY');
          } else history.pushStack(entry);
          const h = useHistoryStore.getState(),
            dest = undo ? h.redoStack : h.undoStack;
          if (dest[dest.length - 1] !== entry) throw Error('HISTORY_FAILED');
          return true;
        } catch (error) {
          if (sameDocument(origin) && runtime.layerRendererRef.current === renderer) {
            for (const c of add) renderer.removeLayer(c.meta.id);
            for (const c of remove) if (!renderer.getLayer(c.meta.id)) install(c);
            renderer.setLayerOrder(from.order.slice());
            useDocumentStore.setState({
              layers: doc.layers,
              activeLayerId: doc.activeLayerId,
              selectedLayerIds: doc.selectedLayerIds,
              layerSelectionAnchorId: doc.layerSelectionAnchorId,
              isDirty: doc.isDirty,
            });
            useHistoryStore.setState({
              undoStack: history.undoStack,
              redoStack: history.redoStack,
            });
          }
          throw error;
        }
      });
      if (ok) {
        requestRecoveryCheckpoint();
        runtime.markLayerDirty(entry.changed.map((c) => c.meta.id));
        runtime.compositeAndRender();
        for (const c of add) runtime.updateThumbnail(c.meta.id);
      }
      return ok;
    } finally {
      tx.abort();
    }
  };
  // History already runs inside the canvas edit queue.
  return replay ? work() : orderCanvasEdit(runtime.layerRendererRef, work, false);
}
export function editStack(runtime: Runtime, action: StackAction) {
  if (action.type !== 'layer.reorder') runtime.onBeforeCanvasMutation?.(action.type);
  return execute(runtime, action);
}
export function replayStack(runtime: Runtime, direction: Direction) {
  const h = useHistoryStore.getState(),
    stack = direction === 'undo' ? h.undoStack : h.redoStack;
  const entry = stack[stack.length - 1];
  return entry?.type === 'layerStack'
    ? execute(runtime, undefined, { entry, direction })
    : undefined;
}
