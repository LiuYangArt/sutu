import {
  documentTarget,
  prepareWrite,
  requireDocumentRecovery,
  sameDocument,
} from '@/document/transactions';
import {
  beginPixelEdit,
  requestRecoveryCheckpoint,
  layerPreviewActive,
} from '@/document/layerRecovery';
import { useDocumentStore, type ResizeCanvasOptions } from '@/stores/document';
import { useHistoryStore, createHistoryEntryId, type HistoryEntry } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { getHistoryOwner } from '@/stores/desktopWorkspaceState';
import { captureResizeBands, writeMergeImage } from './mergeBands';
import { snapshotLayers } from './shared';
import type { UseLayerHistoryNavigationParams as Runtime } from './types';
type Base = Pick<
  Runtime,
  | 'layerRendererRef'
  | 'markLayerDirty'
  | 'compositeAndRender'
  | 'syncGpuLayerForHistory'
  | 'hasPendingGpuCpuSyncTiles'
  | 'onBeforeCanvasMutation'
>;
type Resize = Base & Pick<Runtime, 'updateThumbnailWithSize' | 'resizeGpuCanvasAndUploadLayers'>;
type Entry = Extract<HistoryEntry, { type: 'resizeCanvas' }>;

function reserve(runtime: Base) {
  const renderer = runtime.layerRendererRef.current,
    doc = useDocumentStore.getState(),
    selection = useSelectionStore.getState(),
    history = useHistoryStore.getState(),
    origin = documentTarget();
  if (!renderer || doc.layerSwitchLockedLayerId || layerPreviewActive()) return;
  const tx = prepareWrite(
    {
      ...origin,
      layerId: doc.activeLayerId ?? '',
      selectionGeneration: selection.selectionMaskBuildId,
      expectedSelectionRevision: selection.selectionMaskRevision,
    },
    () => {
      const live = useDocumentStore.getState(),
        h = useHistoryStore.getState();
      return (
        runtime.layerRendererRef.current === renderer &&
        live.layers === doc.layers &&
        live.activeLayerId === doc.activeLayerId &&
        !live.layerSwitchLockedLayerId &&
        live.width === doc.width &&
        live.height === doc.height &&
        h.undoStack === history.undoStack &&
        h.redoStack === history.redoStack &&
        useSelectionStore.getState().revision === selection.revision &&
        !layerPreviewActive()
      );
    }
  );
  if (!tx) return;
  const rollback = (restore: () => void) => {
    if (!sameDocument(origin) || renderer !== runtime.layerRendererRef.current) return;
    try {
      restore();
      useDocumentStore.setState({ width: doc.width, height: doc.height, isDirty: doc.isDirty });
      useHistoryStore.setState({ undoStack: history.undoStack, redoStack: history.redoStack });
      runtime.compositeAndRender();
    } catch (error) {
      requireDocumentRecovery(origin);
      throw error;
    }
  };
  return { tx, renderer, doc, history, rollback, selection };
}

export async function clearWholeLayer(
  runtime: Base & Pick<Runtime, 'updateThumbnail'>,
  id: string,
  color: string
) {
  runtime.onBeforeCanvasMutation?.('clear-layer');
  const owned = reserve(runtime);
  if (!owned) return false;
  const { renderer, doc, history, tx, rollback } = owned;
  try {
    const layer = doc.layers.find((l) => l.id === id);
    if (doc.activeLayerId !== id || !layer || layer.locked || layer.type !== 'raster') return false;
    await runtime.syncGpuLayerForHistory?.(id);
    if (!tx.valid() || runtime.hasPendingGpuCpuSyncTiles?.(id)) return false;
    const before = renderer.getLayerImageData(id);
    if (!before) return false;
    const journal = beginPixelEdit(
      id,
      { x: 0, y: 0, width: doc.width, height: doc.height },
      before
    );
    let after: ImageData | null = null;
    const entryId = createHistoryEntryId('clear-layer');
    const changed = tx.commit(() => {
      try {
        renderer.clearLayer(id, color);
        if (journal && doc.width * doc.height <= 65536) after = renderer.getLayerImageData(id);
        history.pushStroke({
          entryId,
          layerId: id,
          beforeImage: before,
          transferBeforeImage: true,
          snapshotMode: 'cpu',
        });
        const top = useHistoryStore.getState().undoStack.slice(-1)[0];
        if (top?.type !== 'stroke' || top.entryId !== entryId) throw Error('MISSING_CLEAR_HISTORY');
        doc.markDirty();
        runtime.markLayerDirty(id);
        runtime.compositeAndRender();
        return true;
      } catch (error) {
        rollback(() => {
          renderer.setLayerImageData(id, before);
          runtime.markLayerDirty(id);
        });
        throw error;
      }
    });
    if (changed) {
      if (journal && after) journal(after);
      else requestRecoveryCheckpoint();
      runtime.updateThumbnail(id);
    }
    return changed;
  } finally {
    tx.abort();
  }
}

export function replayResize(runtime: Resize, direction: 'undo' | 'redo') {
  const h = useHistoryStore.getState(),
    entry = (direction === 'undo' ? h.undoStack : h.redoStack).slice(-1)[0];
  if (entry?.type === 'resizeCanvas') return resizeSurface(runtime, { direction, entry });
}

export async function resizeSurface(
  runtime: Resize,
  action: ResizeCanvasOptions | { direction: 'undo' | 'redo'; entry: Entry }
) {
  const replay = 'entry' in action ? action : null;
  if (!('entry' in action)) {
    if (![action.width, action.height].every((n) => Number.isSafeInteger(n) && n > 0)) return false;
    runtime.onBeforeCanvasMutation?.('resize-canvas');
  }
  const owned = reserve(runtime);
  if (!owned) return false;
  const { doc, renderer, tx, history, selection, rollback } = owned;
  try {
    const ids = doc.layers.map((l) => l.id);
    const next = replay
      ? replay.direction === 'undo'
        ? {
            width: replay.entry.beforeWidth,
            height: replay.entry.beforeHeight,
            layers: replay.entry.beforeLayers,
          }
        : replay.entry.after
      : undefined;
    if (
      replay &&
      (!next ||
        replay.entry.owner !== getHistoryOwner() ||
        next.layers.length !== ids.length ||
        next.layers.some(
          (l, i) =>
            l.layerId !== ids[i] ||
            l.imageData.width !== next.width ||
            l.imageData.height !== next.height
        ))
    )
      return false;
    if (!('entry' in action) && action.width === doc.width && action.height === doc.height)
      return false;
    for (const id of ids) {
      await runtime.syncGpuLayerForHistory?.(id);
      if (!tx.valid() || runtime.hasPendingGpuCpuSyncTiles?.(id)) return false;
    }
    const before =
      replay?.direction === 'redo'
        ? replay.entry.beforeLayers
        : doc.width * doc.height > 1048576
          ? captureResizeBands(renderer, doc.width, doc.height, ids)
          : snapshotLayers(renderer, doc.layers);
    if (!before) return false;
    const previous = selection.createSnapshot();
    const install = (width: number, height: number, images: Entry['beforeLayers']) => {
      renderer.resize(width, height);
      for (const image of images) writeMergeImage(renderer, image.layerId, image.imageData);
    };
    const size = 'entry' in action ? next! : action;
    const refresh = (width: number, height: number) => {
      runtime.markLayerDirty(ids);
      runtime.resizeGpuCanvasAndUploadLayers?.(width, height, ids);
    };
    const ok = tx.commit(() => {
      try {
        if (next) install(next.width, next.height, next.layers);
        else if (!('entry' in action)) renderer.resizeWithOptions(action);
        useDocumentStore.setState({ width: size.width, height: size.height, isDirty: true });
        selection.deselectAll();
        refresh(size.width, size.height);
        if (replay) {
          if (history[replay.direction]() !== replay.entry) throw Error('STALE_RESIZE_CURSOR');
        } else {
          history.pushResizeCanvas(doc.width, doc.height, before, true);
          const top = useHistoryStore.getState().undoStack.slice(-1)[0];
          if (top?.type !== 'resizeCanvas' || top.beforeLayers !== before)
            throw Error('MISSING_RESIZE_HISTORY');
        }
        runtime.compositeAndRender();
        if (replay?.direction === 'undo')
          replay.entry.after = { width: doc.width, height: doc.height, layers: before };
        return true;
      } catch (error) {
        rollback(() => {
          install(doc.width, doc.height, before);
          selection.applySnapshot(previous);
          refresh(doc.width, doc.height);
        });
        throw error;
      }
    });
    if (ok) {
      requestRecoveryCheckpoint();
      for (const id of ids) runtime.updateThumbnailWithSize(id, size.width, size.height);
    }
    return ok;
  } finally {
    tx.abort();
  }
}
