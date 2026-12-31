import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { useDocumentStore } from '@/stores/document';
import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import { useSelectionStore } from '@/stores/selection';
import { createHistoryEntryId, useHistoryStore, type HistoryEntry } from '@/stores/history';
import { updateWhenLayerReady } from '../canvasRuntime/gpuBackgroundSyncScheduler';
import { GPU_TILE_SIZE } from '../canvasRuntime/shared';
import { isUnallocatedTransparentLayer } from '../canvasRuntime/syncLayerToGpu';
import {
  orderCanvasEdit,
  selectionAtDispatch,
  waitForCanvasEdits,
  selectionCommitInProgress,
} from './canvasEditOrder';
import { clearTiles, prepareClear, type ClearRegion } from './clearSelectionCpu';
import { scheduleHistoryThumbnail } from './historyThumbnailScheduler';
import type { UseLayerOperationsParams } from './types';

type Runtime = Pick<
  UseLayerOperationsParams,
  | 'layerRendererRef'
  | 'markLayerDirty'
  | 'syncGpuLayerForHistory'
  | 'hasPendingGpuCpuSyncTiles'
  | 'clearRuntime'
  | 'onBeforeCanvasMutation'
  | 'compositeAndRender'
> & { updateThumbnail: (id: string) => void };

function present(runtime: Runtime, id: string, region: ClearRegion, changed: boolean) {
  const { layerRendererRef, clearRuntime, markLayerDirty } = runtime;
  const renderer = layerRendererRef.current;
  const layer = renderer?.getLayer(id);
  if (!layer) throw new Error('Missing clear target: ' + id);
  const tiles = changed ? clearTiles(region, GPU_TILE_SIZE) : [];
  if (changed) {
    trackCanvasDirtyTiles(id, tiles, GPU_TILE_SIZE);
    try {
      if (!clearRuntime?.upload(id, tiles)) markLayerDirty(id);
    } catch (error) {
      markLayerDirty(id);
      console.error('[Selection] Tile upload failed, requesting full refresh', id, error);
    }
  }
  useDocumentStore.getState().setDirty(true);
  runtime.compositeAndRender();
  const epoch = getDocumentSessionEpoch();
  const version = getLayerContentVersion(id);
  updateWhenLayerReady(layerRendererRef, id, runtime.hasPendingGpuCpuSyncTiles, () =>
    scheduleHistoryThumbnail({
      direction: 'clear',
      layerId: id,
      run: () => {
        if (
          getDocumentSessionEpoch() === epoch &&
          layerRendererRef.current === renderer &&
          renderer?.getLayer(id) === layer &&
          version === getLayerContentVersion(id)
        )
          runtime.updateThumbnail(id);
      },
    })
  );
}

export function requestClear(runtime: Runtime) {
  const { layerRendererRef, clearRuntime } = runtime;
  const renderer = layerRendererRef.current;
  const { activeLayerId: id, width, height } = useDocumentStore.getState();
  const layer = id && renderer?.getLayer(id);
  if (!id || !layer || !renderer) return Promise.resolve(false);
  const epoch = getDocumentSessionEpoch();
  const valid = () => {
    const doc = useDocumentStore.getState();
    return (
      getDocumentSessionEpoch() === epoch &&
      layerRendererRef.current === renderer &&
      renderer.getLayer(id) === layer &&
      doc.activeLayerId === id &&
      width === doc.width &&
      height === doc.height &&
      doc.layers.some((item) => item.id === id && !item.locked)
    );
  };
  if (!valid()) return Promise.resolve(false);
  const ready = selectionAtDispatch(valid);
  const initialVersion = getLayerContentVersion(id);
  const canAdvance =
    !!waitForCanvasEdits(layerRendererRef) || clearRuntime?.busy() || selectionCommitInProgress();
  return orderCanvasEdit(
    layerRendererRef,
    async () => {
      await clearRuntime?.finish();
      if (!valid() || !(await ready()) || !valid()) return false;
      if (!canAdvance && getLayerContentVersion(id) !== initialVersion) return false;
      runtime.onBeforeCanvasMutation?.('clear-selection');
      if (!valid() || clearRuntime?.busy()) return false;
      const state = useSelectionStore.getState();
      const mask = state.selectionMask;
      if (!state.hasSelection || !mask || state.selectionMaskPending) return false;
      const version = getLayerContentVersion(id);
      const plan = prepareClear(mask, width, height);
      if (!plan) return false;
      const entryId = createHistoryEntryId('clear-selection');
      const committed = clearRuntime?.commit?.({
        id,
        entryId,
        mask,
        region: plan.region,
        binary: plan.binary,
        revision: state.selectionMaskRevision ?? state.selectionMaskBuildId,
        valid: () =>
          valid() &&
          getLayerContentVersion(id) === version &&
          useSelectionStore.getState().selectionMask === mask &&
          useSelectionStore.getState().selectionMaskBuildId === state.selectionMaskBuildId &&
          useSelectionStore.getState().selectionMaskRevision === state.selectionMaskRevision &&
          !useSelectionStore.getState().selectionMaskPending &&
          !clearRuntime.busy(),
      });
      if (committed) {
        trackCanvasDirtyTiles(id, committed, GPU_TILE_SIZE);
        present(runtime, id, plan.region, false);
        return true;
      }
      await runtime.syncGpuLayerForHistory?.(id);
      const current = useSelectionStore.getState();
      if (
        !valid() ||
        current.selectionMask !== mask ||
        current.selectionMaskPending ||
        !current.hasSelection ||
        current.selectionMaskBuildId !== state.selectionMaskBuildId ||
        current.selectionMaskRevision !== state.selectionMaskRevision ||
        getLayerContentVersion(id) !== version ||
        clearRuntime?.busy()
      )
        return false;
      if (runtime.hasPendingGpuCpuSyncTiles?.(id))
        throw new Error('Incomplete clear readback: ' + id);
      const changed = !isUnallocatedTransparentLayer(layer);
      const beforeImage = renderer.getLayerImageData(id, plan.region);
      if (!beforeImage) throw new Error('Missing clear snapshot: ' + id);
      try {
        if (changed) plan.draw(layer.ctx);
        useHistoryStore.getState().pushStroke({
          layerId: id,
          entryId,
          snapshotMode: 'cpu',
          beforeImage,
          snapshotRegion: plan.region,
          transferBeforeImage: true,
        });
        const stack = useHistoryStore.getState().undoStack;
        const last = stack[stack.length - 1];
        if (last?.type !== 'stroke' || last.entryId !== entryId)
          throw Error('Missing CPU clear history ' + entryId);
      } catch (error) {
        const stack = useHistoryStore.getState().undoStack;
        const last = stack[stack.length - 1];
        if (last?.type === 'stroke' && last.entryId === entryId) {
          present(runtime, id, plan.region, changed);
        } else if (changed) {
          renderer.setLayerImageData(id, beforeImage, plan.region.x, plan.region.y);
          runtime.markLayerDirty(id);
          runtime.compositeAndRender();
        }
        throw error;
      }
      present(runtime, id, plan.region, changed);
      return true;
    },
    false
  );
}

// Keep both stacks intact until all required writes have succeeded.
export function replayClear(
  runtime: Runtime,
  direction: 'undo' | 'redo',
  pop: () => HistoryEntry | null
) {
  const peek = () => {
    const history = useHistoryStore.getState();
    const stack = direction === 'undo' ? history.undoStack : history.redoStack;
    return stack[stack.length - 1];
  };
  const entry = peek();
  if (
    entry?.type === 'stroke' &&
    entry.snapshotMode === 'gpu' &&
    entry.entryId.startsWith('clear-selection-') &&
    runtime.clearRuntime?.replay
  ) {
    const replay = runtime.clearRuntime.replay;
    const id = entry.layerId;
    return (async () => {
      const renderer = runtime.layerRendererRef.current;
      const epoch = getDocumentSessionEpoch();
      const layer = renderer?.getLayer(id);
      if (!renderer || !layer || runtime.clearRuntime?.busy()) return false;
      const sameTarget = () =>
        epoch === getDocumentSessionEpoch() &&
        renderer === runtime.layerRendererRef.current &&
        layer === renderer.getLayer(id);
      const result = replay(id, entry.entryId, direction);
      if (!result) return false;
      if (result.sync) {
        try {
          await runtime.syncGpuLayerForHistory?.(id);
          if (!sameTarget()) return false;
          if (runtime.hasPendingGpuCpuSyncTiles?.(id) || peek() !== entry)
            throw Error('Incomplete GPU history synchronization: ' + id);
        } catch (error) {
          if (!sameTarget()) return false;
          const restored = replay(id, entry.entryId, direction === 'undo' ? 'redo' : 'undo');
          if (!restored) throw Error('Cannot restore GPU clear after failed sync: ' + id);
          // Replay tracks a new pending version, including any partially written CPU tiles.
          await runtime.syncGpuLayerForHistory?.(id);
          console.error('[History] GPU clear replay rolled back', direction, id, error);
          return false;
        }
      }
      if (pop() !== entry) throw Error('Unexpected GPU clear history entry: ' + id);
      trackCanvasDirtyTiles(id, result.tiles, GPU_TILE_SIZE);
      useDocumentStore.getState().setDirty(true);
      runtime.compositeAndRender();
      const version = getLayerContentVersion(id);
      updateWhenLayerReady(runtime.layerRendererRef, id, runtime.hasPendingGpuCpuSyncTiles, () =>
        scheduleHistoryThumbnail({
          direction,
          layerId: id,
          run: () => {
            if (sameTarget() && version === getLayerContentVersion(id)) runtime.updateThumbnail(id);
          },
        })
      );
      return true;
    })();
  }
  if (
    entry?.type !== 'stroke' ||
    !entry.entryId.startsWith('clear-selection-') ||
    !entry.snapshotRegion ||
    entry.snapshotMode !== 'cpu'
  )
    return null;
  const region = entry.snapshotRegion;
  const id = entry.layerId;
  const renderer = runtime.layerRendererRef.current;
  const layer = renderer?.getLayer(id);
  const version = getLayerContentVersion(id);
  const epoch = getDocumentSessionEpoch();
  const apply = async () => {
    const image = direction === 'undo' ? entry.beforeImage : entry.afterImage;
    if (
      !renderer ||
      !layer ||
      !image ||
      image.width !== region.width ||
      image.height !== region.height
    )
      return false;
    await runtime.syncGpuLayerForHistory?.(id);
    if (
      epoch !== getDocumentSessionEpoch() ||
      renderer !== runtime.layerRendererRef.current ||
      renderer.getLayer(id) !== layer ||
      runtime.hasPendingGpuCpuSyncTiles?.(id) ||
      version !== getLayerContentVersion(id) ||
      runtime.clearRuntime?.busy() ||
      peek() !== entry
    )
      return false;
    if (direction === 'undo' && !entry.afterImage) {
      const after = renderer.getLayerImageData(id, region);
      if (!after) return false;
      entry.afterImage = after;
    }
    renderer.setLayerImageData(id, image, region.x, region.y);
    if (pop() !== entry) throw new Error('Unexpected clear history entry: ' + id);
    present(runtime, id, region, true);
    return true;
  };
  return apply().catch((error) => {
    console.error('[History] Clear replay failed', direction, id, error);
    return false;
  });
}
