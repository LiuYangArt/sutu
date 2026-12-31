import { getHistoryOwner } from '@/stores/desktopWorkspaceState';
import { composeBands, writeMergeImage } from './mergeBands';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore, type HistoryEntry } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  documentTarget,
  prepareWrite,
  sameDocument,
  requireDocumentRecovery,
} from '@/document/transactions';
import { requestRecoveryCheckpoint, layerPreviewActive } from '@/document/layerRecovery';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { selectionCommitInProgress } from './canvasEditOrder';
import type { UseLayerHistoryNavigationParams } from './types';

type Runtime = Pick<
  UseLayerHistoryNavigationParams,
  | 'layerRendererRef'
  | 'compositeAndRender'
  | 'markLayerDirty'
  | 'updateThumbnail'
  | 'syncGpuLayerForHistory'
  | 'hasPendingGpuCpuSyncTiles'
  | 'onBeforeCanvasMutation'
>;
type Entry = Extract<HistoryEntry, { type: 'mergeLayers' | 'mergeBands' }>;
type Doc = ReturnType<typeof useDocumentStore.getState>;

function compose(renderer: LayerRenderer, doc: Doc, layers: Layer[], target: Layer): Entry {
  const removed = layers.filter((l) => l !== target);
  const beforeOrder = doc.layers.map((l) => l.id);
  const meta = {
    timestamp: Date.now(),
    epoch: getHistoryOwner(),
    targetLayerId: target.id,
    targetBeforeMeta: { ...target },
    targetAfterMeta: { ...target, opacity: 100, blendMode: 'normal' as const },
    beforeOrder,
    afterOrder: beforeOrder.filter((id) => !removed.some((l) => l.id === id)),
    beforeSelection: {
      activeLayerId: doc.activeLayerId,
      selectedLayerIds: [...doc.selectedLayerIds],
      layerSelectionAnchorId: doc.layerSelectionAnchorId,
    },
    afterSelection: {
      activeLayerId: target.id,
      selectedLayerIds: [target.id],
      layerSelectionAnchorId: target.id,
    },
  };
  if (doc.width * doc.height > 1048576) {
    const { sources, result } = composeBands(renderer, doc.width, doc.height, layers);
    return {
      ...meta,
      type: 'mergeBands',
      targetBeforeImage: sources[layers.indexOf(target)]!,
      targetAfterImage: result,
      removedLayers: removed.map((l) => ({
        layerId: l.id,
        layerIndex: doc.layers.indexOf(l),
        layerMeta: { ...l },
        imageData: sources[layers.indexOf(l)]!,
      })),
    };
  }
  const temp = new LayerRenderer(doc.width, doc.height);
  const snapshots = layers.map((layer) => {
    const imageData = renderer.getLayerImageData(layer.id);
    if (!imageData) throw Error('MISSING_MERGE_SOURCE');
    temp.createLayer(layer.id, { ...layer, visible: true, isBackground: false });
    temp.setLayerImageData(layer.id, imageData);
    return {
      layerId: layer.id,
      layerIndex: doc.layers.indexOf(layer),
      layerMeta: { ...layer },
      imageData,
    };
  });
  temp.setLayerOrder(layers.map((l) => l.id));
  const ctx = temp.composite().getContext('2d');
  if (!ctx) throw Error('MERGE_COMPOSITE_FAILED');
  const removedLayers = snapshots.filter((s) => s.layerId !== target.id);
  return {
    ...meta,
    type: 'mergeLayers',
    targetBeforeImage: snapshots.find((s) => s.layerId === target.id)!.imageData,
    targetAfterImage: ctx.getImageData(0, 0, doc.width, doc.height),
    removedLayers,
  };
}
function install(renderer: LayerRenderer, doc: Doc, entry: Entry, before: boolean) {
  const order = before ? entry.beforeOrder : entry.afterOrder;
  const lookup = new Map(doc.layers.map((l) => [l.id, l]));
  const target = before ? entry.targetBeforeMeta : entry.targetAfterMeta;
  lookup.set(target.id, target);
  writeMergeImage(renderer, target.id, before ? entry.targetBeforeImage : entry.targetAfterImage);
  renderer.updateLayer(target.id, { blendMode: target.blendMode, opacity: target.opacity });
  for (const item of entry.removedLayers) {
    if (before) {
      if (!renderer.getLayer(item.layerId)) renderer.createLayer(item.layerId, item.layerMeta);
      writeMergeImage(renderer, item.layerId, item.imageData);
      lookup.set(item.layerId, item.layerMeta);
    } else renderer.removeLayer(item.layerId);
  }
  renderer.setLayerOrder(order.slice());
  const selection = before ? entry.beforeSelection : entry.afterSelection;
  useDocumentStore.setState({
    layers: order.map((id) => lookup.get(id)!),
    ...selection,
    selectedLayerIds: [...selection.selectedLayerIds],
    isDirty: true,
  });
}
export function mergeTransaction(
  runtime: Runtime,
  ids: string[],
  all: boolean,
  skip: (locked: number, background: number) => void,
  replay?: { direction: 'undo' | 'redo'; entry: Entry }
): number | Promise<number> {
  if (!replay) {
    if (
      !ids.length ||
      (!all &&
        ids.length === 1 &&
        useDocumentStore.getState().layers.findIndex((l) => l.id === ids[0]) <= 0)
    )
      return 0;
    runtime.onBeforeCanvasMutation?.('merge-layers');
  }
  const renderer = runtime.layerRendererRef.current,
    doc = useDocumentStore.getState(),
    h = useHistoryStore.getState(),
    origin = documentTarget(),
    s = useSelectionStore.getState();
  if (!renderer || doc.layerSwitchLockedLayerId) return 0;
  const undo = replay?.direction === 'undo';
  const selected = new Set(ids);
  let layers = doc.layers.filter((l) => selected.has(l.id));
  const down = selected.size === 1 && !all;
  if (replay) {
    const expected = undo ? replay.entry.afterOrder : replay.entry.beforeOrder;
    if (
      (replay.entry.epoch !== undefined && replay.entry.epoch !== getHistoryOwner()) ||
      expected.length !== doc.layers.length ||
      expected.some((id, i) => doc.layers[i]?.id !== id) ||
      !renderer.getLayer(replay.entry.targetLayerId)
    )
      return 0;
  } else {
    if (layers.length !== selected.size) return 0;
    if (down) {
      const upper = layers[0]!,
        lower = doc.layers[doc.layers.indexOf(upper) - 1];
      if (
        !lower ||
        lower.type !== 'raster' ||
        !upper.visible ||
        !lower.visible ||
        upper.locked ||
        lower.locked
      )
        return 0;
      layers = [lower, upper];
    } else {
      skip(
        layers.filter((l) => l.locked).length,
        layers.filter((l) => !l.locked && l.isBackground && !all).length
      );
      layers = layers.filter((l) => !l.locked && (all || !l.isBackground));
    }
    if (layers.length < 2) return 0;
  }
  const pending = layers.filter((l) => runtime.hasPendingGpuCpuSyncTiles?.(l.id));
  const refs = pending.map((l) => renderer.getLayer(l.id));
  const tx = prepareWrite(
    {
      ...origin,
      layerId: doc.activeLayerId ?? '',
      selectionGeneration: s.selectionMaskBuildId,
      expectedSelectionRevision: s.selectionMaskRevision,
    },
    () => {
      const d = useDocumentStore.getState(),
        history = useHistoryStore.getState();
      return (
        renderer === runtime.layerRendererRef.current &&
        d.layers === doc.layers &&
        d.activeLayerId === doc.activeLayerId &&
        d.selectedLayerIds === doc.selectedLayerIds &&
        d.width === doc.width &&
        d.height === doc.height &&
        !d.layerSwitchLockedLayerId &&
        useSelectionStore.getState().revision === s.revision &&
        useSelectionStore.getState().selectionMaskBuildId === s.selectionMaskBuildId &&
        history.undoStack === h.undoStack &&
        history.redoStack === h.redoStack &&
        !selectionCommitInProgress() &&
        !floatingEditSessionStore.hasActive() &&
        !layerPreviewActive() &&
        pending.every((l, i) => refs[i] && renderer.getLayer(l.id) === refs[i])
      );
    }
  );
  if (!tx) return 0;
  const publish = () => {
    if (!tx.valid() || layers.some((l) => runtime.hasPendingGpuCpuSyncTiles?.(l.id))) return 0;
    const entry =
      replay?.entry ?? compose(renderer, doc, layers, layers[down ? 0 : layers.length - 1]!);
    if (
      !tx.commit(() => {
        try {
          install(renderer, doc, entry, undo);
          if (replay) {
            if (h[replay.direction]() !== entry) throw Error('STALE_MERGE_HISTORY');
          } else h.pushPreparedMerge(entry);
          const latest = useHistoryStore.getState();
          if ((undo ? latest.redoStack : latest.undoStack).slice(-1)[0] !== entry)
            throw Error('MISSING_MERGE_HISTORY');
          return true;
        } catch (error) {
          if (sameDocument(origin) && runtime.layerRendererRef.current === renderer) {
            try {
              install(renderer, doc, entry, !undo);
            } catch (failure) {
              requireDocumentRecovery(origin);
              throw failure;
            } finally {
              useDocumentStore.setState({
                layers: doc.layers,
                activeLayerId: doc.activeLayerId,
                selectedLayerIds: doc.selectedLayerIds,
                layerSelectionAnchorId: doc.layerSelectionAnchorId,
                isDirty: doc.isDirty,
              });
              useHistoryStore.setState({ undoStack: h.undoStack, redoStack: h.redoStack });
            }
          }
          throw error;
        }
      })
    )
      return 0;
    requestRecoveryCheckpoint();
    runtime.markLayerDirty([entry.targetLayerId, ...entry.removedLayers.map((l) => l.layerId)]);
    runtime.compositeAndRender();
    runtime.updateThumbnail(entry.targetLayerId);
    if (undo) for (const item of entry.removedLayers) runtime.updateThumbnail(item.layerId);
    return entry.removedLayers.length + 1;
  };
  if (pending.length)
    return (async () => {
      try {
        for (const l of pending) {
          await runtime.syncGpuLayerForHistory?.(l.id);
          if (!tx.valid()) return 0;
        }
        return publish();
      } finally {
        tx.abort();
      }
    })();
  try {
    return publish();
  } finally {
    tx.abort();
  }
}
export function replayMerge(runtime: Runtime, direction: 'undo' | 'redo') {
  const h = useHistoryStore.getState(),
    entry = (direction === 'undo' ? h.undoStack : h.redoStack).slice(-1)[0];
  if (entry?.type !== 'mergeLayers' && entry?.type !== 'mergeBands') return;
  return Promise.resolve(
    mergeTransaction(runtime, [], false, () => undefined, { direction, entry })
  ).then(Boolean);
}
