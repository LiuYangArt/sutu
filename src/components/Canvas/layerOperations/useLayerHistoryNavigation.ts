import { uploadPlacement } from './placementTiles';
import { requestRecoveryCheckpoint, beginPixelEdit } from '@/document/layerRecovery';
import { replayLayerProperties } from '@/document/layerProperties';
import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { replayClear } from './clearSelectionRuntime';
import { orderCanvasEdit, selectionCommitInProgress, waitForCanvasEdits } from './canvasEditOrder';
import type { UseLayerOperationsParams } from './types';
import { useCallback, useRef } from 'react';
import type React from 'react';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore, type HistoryEntry } from '@/stores/history';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { cloneImageData, snapshotLayers } from './shared';
import {
  scheduleHistoryThumbnail,
  type HistoryThumbnailDirection,
} from './historyThumbnailScheduler';
import {
  logMoveSelectionPerfDiag,
  logMoveSelectionPerfPhaseEnd,
} from '../moveTool/moveSelectionPerfTracking';

function describeHistoryEntry(entry: HistoryEntry | null): object | null {
  if (!entry) return null;
  if ('entryId' in entry) {
    return { type: entry.type, entryId: entry.entryId };
  }
  return { type: entry.type };
}
interface UseLayerHistoryNavigationParams {
  clearRuntime?: UseLayerOperationsParams['clearRuntime'];
  hasPendingGpuCpuSyncTiles?: (id: string) => boolean;
  undo: ReturnType<typeof useHistoryStore.getState>['undo'];
  redo: ReturnType<typeof useHistoryStore.getState>['redo'];
  layers: Layer[];
  onBeforeCanvasMutation?: (reason?: string) => void;
  layerRendererRef: React.RefObject<LayerRenderer | null>;
  applyGpuStrokeHistory?: (
    entryId: string,
    direction: 'undo' | 'redo',
    layerId: string,
    group?: { layerId: string; entryId: string }[]
  ) => Promise<boolean>;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  updateThumbnail: (layerId: string) => void;
  updateThumbnailWithSize: (layerId: string, docWidth: number, docHeight: number) => void;
  syncGpuLayerForHistory?: (layerId: string) => Promise<boolean>;
}

export function useLayerHistoryNavigation({
  clearRuntime,
  hasPendingGpuCpuSyncTiles,
  undo,
  redo,
  layers,
  onBeforeCanvasMutation,
  layerRendererRef,
  applyGpuStrokeHistory,
  markLayerDirty,
  compositeAndRender,
  updateThumbnail,
  updateThumbnailWithSize,
  syncGpuLayerForHistory,
}: UseLayerHistoryNavigationParams) {
  const operationStartedAtRef = useRef<Record<HistoryThumbnailDirection, number | null>>({
    undo: null,
    redo: null,
  });
  const queueThumbnail = useCallback(
    (
      direction: HistoryThumbnailDirection,
      layerId: string,
      update: () => void = () => updateThumbnail(layerId)
    ) => {
      scheduleHistoryThumbnail({
        direction,
        layerId,
        run: () => {
          const startedAt = performance.now();
          logMoveSelectionPerfDiag(`${direction}-thumbnail-start`, { layerId });
          try {
            update();
          } finally {
            logMoveSelectionPerfPhaseEnd(`${direction}-thumbnail-end`, startedAt, { layerId });
          }
        },
      });
    },
    [updateThumbnail]
  );

  const applySelectionSnapshot = useCallback(
    (direction: HistoryThumbnailDirection, snapshot: SelectionSnapshot) => {
      const startedAt = performance.now();
      logMoveSelectionPerfDiag(`${direction}-selection-apply-start`);
      useSelectionStore.getState().applySnapshot(snapshot);
      logMoveSelectionPerfPhaseEnd(`${direction}-selection-apply-end`, startedAt);
    },
    []
  );
  const restorePoppedUndoEntry = useCallback(
    (expectedEntry: HistoryEntry): boolean => {
      const restored = redo();
      if (restored !== expectedEntry) {
        console.error('[History] Failed to restore rejected undo entry to undo stack', {
          expected: describeHistoryEntry(expectedEntry),
          restored: describeHistoryEntry(restored),
        });
        return false;
      }
      return true;
    },
    [redo]
  );

  const restorePoppedRedoEntry = useCallback(
    (expectedEntry: HistoryEntry): boolean => {
      const restored = undo();
      if (restored !== expectedEntry) {
        console.error('[History] Failed to restore rejected redo entry to redo stack', {
          expected: describeHistoryEntry(expectedEntry),
          restored: describeHistoryEntry(restored),
        });
        return false;
      }
      return true;
    },
    [undo]
  );
  const renderStableFrame = useCallback(
    (direction: HistoryThumbnailDirection, layerIds?: string | string[]) => {
      const startedAt = performance.now();
      logMoveSelectionPerfDiag(`${direction}-render-start`, { layerIds });
      compositeAndRender();
      const operationStartedAt = operationStartedAtRef.current[direction];
      logMoveSelectionPerfPhaseEnd(`${direction}-render-end`, startedAt, {
        layerIds,
        stableFrame: true,
        shortcutToStableFrameMs:
          operationStartedAt === null ? undefined : performance.now() - operationStartedAt,
      });
      operationStartedAtRef.current[direction] = null;
    },
    [compositeAndRender]
  );
  const replay = useCallback(
    (direction: 'undo' | 'redo') => {
      const result = replayLayerProperties(direction, {
        renderer: layerRendererRef.current,
        refresh: (ids) => {
          renderStableFrame(direction);
          markLayerDirty(ids);
        },
      });
      if (result !== undefined) return Promise.resolve(result);
      return replayClear(
        {
          layerRendererRef,
          clearRuntime,
          hasPendingGpuCpuSyncTiles,
          markLayerDirty,
          compositeAndRender,
          updateThumbnail,
          syncGpuLayerForHistory,
        },
        direction,
        direction === 'undo' ? undo : redo
      );
    },
    [
      renderStableFrame,
      layerRendererRef,
      clearRuntime,
      hasPendingGpuCpuSyncTiles,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
      syncGpuLayerForHistory,
      undo,
      redo,
    ]
  );
  const applyUndoStep = useCallback(async (): Promise<boolean> => {
    onBeforeCanvasMutation?.('history-undo');
    const clear = replay('undo');
    if (clear) return clear;
    let entry = undo();
    while (entry) {
      while (entry && (entry.type === 'stroke' || entry.type === 'transform')) {
        const currentEntry = entry;
        const hasValidLayer =
          currentEntry.type === 'stroke'
            ? layers.some((l) => l.id === currentEntry.layerId)
            : currentEntry.layers.some((layer) =>
                layers.some((candidate) => candidate.id === layer.layerId)
              );
        if (hasValidLayer) {
          break;
        }
        entry = undo();
        if (!entry) return false;
      }

      if (entry.type === 'selection') {
        entry.after = useSelectionStore.getState().createSnapshot();
        applySelectionSnapshot('undo', entry.before);
        return true;
      }

      const poppedEntry = entry;
      const renderer = layerRendererRef.current;
      if (!renderer) {
        restorePoppedUndoEntry(poppedEntry);
        return false;
      }
      let skippedBrokenEntry = false;

      switch (entry.type) {
        case 'stroke': {
          const gpuApplied =
            entry.snapshotMode === 'gpu' &&
            (await applyGpuStrokeHistory?.(entry.entryId, 'undo', entry.layerId));
          if (entry.snapshotMode === 'gpu' && !gpuApplied) {
            logMoveSelectionPerfDiag('undo-cpu-read-start', {
              layerId: entry.layerId,
              entryId: entry.entryId,
              fallback: true,
              reason: applyGpuStrokeHistory ? 'gpu-apply-rejected' : 'gpu-apply-unavailable',
            });
          }
          if (gpuApplied) {
            if (entry.selectionBefore) {
              entry.selectionAfter = useSelectionStore.getState().createSnapshot();
              applySelectionSnapshot('undo', entry.selectionBefore);
            }
            renderStableFrame('undo');
            queueThumbnail('undo', entry.layerId);
            break;
          }

          if (!entry.beforeImage) {
            console.error(
              '[History] GPU undo rejected without a CPU beforeImage; preserving entry',
              {
                layerId: entry.layerId,
                entryId: entry.entryId,
                snapshotMode: entry.snapshotMode,
              }
            );
            restorePoppedUndoEntry(poppedEntry);
            return false;
          }

          const cpuReadStartedAt = performance.now();
          await syncGpuLayerForHistory?.(entry.layerId);
          const currentImageData = renderer.getLayerImageData(entry.layerId, entry.snapshotRegion);
          logMoveSelectionPerfPhaseEnd('undo-cpu-read-end', cpuReadStartedAt, {
            layerId: entry.layerId,
            entryId: entry.entryId,
            bytes: currentImageData ? currentImageData.width * currentImageData.height * 4 : 0,
            fallback: entry.snapshotMode === 'gpu',
          });
          if (currentImageData) {
            entry.afterImage = currentImageData;
          }
          const journal =
            entry.entryId.startsWith('image-placement-') && entry.snapshotRegion
              ? beginPixelEdit(entry.layerId, entry.snapshotRegion)
              : undefined;
          if (entry.snapshotRegion) {
            const { x, y } = entry.snapshotRegion;
            renderer.setLayerImageData(entry.layerId, entry.beforeImage, x, y);
          } else {
            renderer.setLayerImageData(entry.layerId, entry.beforeImage);
          }
          if (entry.selectionBefore) {
            entry.selectionAfter = useSelectionStore.getState().createSnapshot();
            applySelectionSnapshot('undo', entry.selectionBefore);
          }
          if (entry.entryId.startsWith('image-placement-') && entry.snapshotRegion)
            uploadPlacement(entry.layerId, entry.snapshotRegion, { markLayerDirty, clearRuntime });
          else markLayerDirty(entry.layerId);
          journal?.(entry.beforeImage);
          renderStableFrame('undo');
          queueThumbnail('undo', entry.layerId);
          break;
        }
        case 'transform': {
          const gpuLayer =
            entry.layers.length === 1 || entry.layers.every((l) => l.gpuOnly)
              ? entry.layers[0]
              : null;
          const group =
            entry.layers.length > 1 && gpuLayer
              ? entry.layers.map((l) => ({
                  layerId: l.layerId,
                  entryId: l.gpuOnly ? l.historyId! : '',
                }))
              : null;
          let gpuApplied = false;
          try {
            gpuApplied =
              entry.snapshotMode === 'gpu' &&
              !!gpuLayer &&
              (group
                ? group.every((l) => layers.some((existing) => existing.id === l.layerId)) &&
                  !!(await applyGpuStrokeHistory?.(entry.entryId, 'undo', gpuLayer.layerId, group))
                : !!(await applyGpuStrokeHistory?.(entry.entryId, 'undo', gpuLayer.layerId)));
          } catch (error) {
            restorePoppedUndoEntry(entry);
            throw error;
          }
          if (!gpuApplied && gpuLayer?.gpuOnly) {
            restorePoppedUndoEntry(entry);
            console.error('GPU transform history unavailable', entry.entryId);
            return false;
          }
          if (gpuApplied && gpuLayer) {
            if (entry.selectionBefore) {
              entry.selectionAfter = useSelectionStore.getState().createSnapshot();
              applySelectionSnapshot('undo', entry.selectionBefore);
            }
            renderStableFrame('undo');
            for (const item of entry.layers) queueThumbnail('undo', item.layerId);
            break;
          }
          const restoredLayerIds: string[] = [];
          for (const layer of entry.layers) {
            if (!layers.some((candidate) => candidate.id === layer.layerId)) continue;
            if (layer.gpuOnly) throw new Error('Unexpected GPU-only transform');
            const currentImageData = renderer.getLayerImageData(layer.layerId);
            if (currentImageData && !layer.afterImage) {
              layer.afterImage = cloneImageData(currentImageData);
            }
            renderer.setLayerImageData(layer.layerId, layer.beforeImage);
            restoredLayerIds.push(layer.layerId);
          }

          if (restoredLayerIds.length <= 0) {
            skippedBrokenEntry = true;
            break;
          }

          if (entry.selectionBefore) {
            entry.selectionAfter = useSelectionStore.getState().createSnapshot();
            applySelectionSnapshot('undo', entry.selectionBefore);
          }

          markLayerDirty(restoredLayerIds);
          renderStableFrame('undo');
          for (const layerId of restoredLayerIds) {
            queueThumbnail('undo', layerId);
          }
          break;
        }
        case 'layerProps':
          // Skipping an orphaned pixel step can expose a property step after the initial peek.
          if (!restorePoppedUndoEntry(entry)) return false;
          return replay('undo') ?? false;
        case 'resizeCanvas': {
          const docState = useDocumentStore.getState();
          const afterLayers = snapshotLayers(renderer, docState.layers);
          if (!afterLayers) return false;

          entry.after = { width: docState.width, height: docState.height, layers: afterLayers };
          renderer.resize(entry.beforeWidth, entry.beforeHeight);
          for (const layer of entry.beforeLayers) {
            renderer.setLayerImageData(layer.layerId, layer.imageData);
          }

          const beforeWidth = entry.beforeWidth;
          const beforeHeight = entry.beforeHeight;
          useDocumentStore.setState({ width: beforeWidth, height: beforeHeight });
          useSelectionStore.getState().deselectAll();
          renderStableFrame('undo');
          markLayerDirty(docState.layers.map((layer) => layer.id));
          for (const layer of docState.layers) {
            queueThumbnail('undo', layer.id, () =>
              updateThumbnailWithSize(layer.id, beforeWidth, beforeHeight)
            );
          }
          break;
        }
        case 'addLayer': {
          const { removeLayer } = useDocumentStore.getState();
          renderer.removeLayer(entry.layerId);
          removeLayer(entry.layerId);
          if (entry.placement) {
            useDocumentStore.setState(entry.placement.previous);
            requestRecoveryCheckpoint();
          }
          renderStableFrame('undo');
          markLayerDirty(entry.layerId);
          break;
        }
        case 'removeLayer': {
          const removeLayerEntry = entry;
          useDocumentStore.setState((state) => {
            const newLayers = [...state.layers];
            newLayers.splice(removeLayerEntry.layerIndex, 0, removeLayerEntry.layerMeta);
            return {
              layers: newLayers,
              activeLayerId: removeLayerEntry.layerId,
              selectedLayerIds: [removeLayerEntry.layerId],
              layerSelectionAnchorId: removeLayerEntry.layerId,
            };
          });
          renderer.createLayer(removeLayerEntry.layerId, {
            visible: removeLayerEntry.layerMeta.visible,
            opacity: removeLayerEntry.layerMeta.opacity,
            blendMode: removeLayerEntry.layerMeta.blendMode,
            isBackground: removeLayerEntry.layerMeta.isBackground,
          });
          renderer.setLayerImageData(removeLayerEntry.layerId, removeLayerEntry.imageData);
          renderer.setLayerOrder(useDocumentStore.getState().layers.map((l) => l.id));
          renderStableFrame('undo');
          markLayerDirty(removeLayerEntry.layerId);
          queueThumbnail('undo', removeLayerEntry.layerId);
          break;
        }
        case 'removeLayers': {
          const removeLayersEntry = entry;
          const restored = [...removeLayersEntry.layers].sort(
            (a, b) => a.layerIndex - b.layerIndex
          );
          useDocumentStore.setState((state) => {
            const newLayers = [...state.layers];
            for (const layer of restored) {
              newLayers.splice(layer.layerIndex, 0, layer.layerMeta);
            }
            return {
              layers: newLayers,
              activeLayerId: removeLayersEntry.beforeSelection.activeLayerId,
              selectedLayerIds: [...removeLayersEntry.beforeSelection.selectedLayerIds],
              layerSelectionAnchorId: removeLayersEntry.beforeSelection.layerSelectionAnchorId,
            };
          });

          for (const layer of restored) {
            renderer.createLayer(layer.layerId, {
              visible: layer.layerMeta.visible,
              opacity: layer.layerMeta.opacity,
              blendMode: layer.layerMeta.blendMode,
              isBackground: layer.layerMeta.isBackground,
            });
            renderer.setLayerImageData(layer.layerId, layer.imageData);
          }

          renderer.setLayerOrder(useDocumentStore.getState().layers.map((l) => l.id));
          renderStableFrame('undo');
          markLayerDirty(restored.map((layer) => layer.layerId));
          for (const layer of restored) {
            queueThumbnail('undo', layer.layerId);
          }
          break;
        }
        case 'mergeLayers': {
          const mergeLayersEntry = entry;
          const restored = [...mergeLayersEntry.removedLayers].sort(
            (a, b) => a.layerIndex - b.layerIndex
          );
          useDocumentStore.setState((state) => {
            const mergedTargetRestored = state.layers.map((layer) =>
              layer.id === mergeLayersEntry.targetLayerId
                ? { ...mergeLayersEntry.targetBeforeMeta }
                : layer
            );
            const newLayers = [...mergedTargetRestored];
            for (const layer of restored) {
              newLayers.splice(layer.layerIndex, 0, layer.layerMeta);
            }
            return {
              layers: newLayers,
              activeLayerId: mergeLayersEntry.beforeSelection.activeLayerId,
              selectedLayerIds: [...mergeLayersEntry.beforeSelection.selectedLayerIds],
              layerSelectionAnchorId: mergeLayersEntry.beforeSelection.layerSelectionAnchorId,
            };
          });

          const targetLayer = renderer.getLayer(mergeLayersEntry.targetLayerId);
          if (targetLayer) {
            renderer.updateLayer(mergeLayersEntry.targetLayerId, {
              visible: mergeLayersEntry.targetBeforeMeta.visible,
              opacity: mergeLayersEntry.targetBeforeMeta.opacity,
              blendMode: mergeLayersEntry.targetBeforeMeta.blendMode,
              isBackground: mergeLayersEntry.targetBeforeMeta.isBackground,
            });
            renderer.setLayerImageData(
              mergeLayersEntry.targetLayerId,
              mergeLayersEntry.targetBeforeImage
            );
          } else {
            renderer.createLayer(mergeLayersEntry.targetLayerId, {
              visible: mergeLayersEntry.targetBeforeMeta.visible,
              opacity: mergeLayersEntry.targetBeforeMeta.opacity,
              blendMode: mergeLayersEntry.targetBeforeMeta.blendMode,
              isBackground: mergeLayersEntry.targetBeforeMeta.isBackground,
            });
            renderer.setLayerImageData(
              mergeLayersEntry.targetLayerId,
              mergeLayersEntry.targetBeforeImage
            );
          }

          for (const layer of restored) {
            renderer.createLayer(layer.layerId, {
              visible: layer.layerMeta.visible,
              opacity: layer.layerMeta.opacity,
              blendMode: layer.layerMeta.blendMode,
              isBackground: layer.layerMeta.isBackground,
            });
            renderer.setLayerImageData(layer.layerId, layer.imageData);
          }

          renderer.setLayerOrder(mergeLayersEntry.beforeOrder);
          renderStableFrame('undo');
          markLayerDirty([
            mergeLayersEntry.targetLayerId,
            ...restored.map((layer) => layer.layerId),
          ]);
          queueThumbnail('undo', mergeLayersEntry.targetLayerId);
          for (const layer of restored) {
            queueThumbnail('undo', layer.layerId);
          }
          break;
        }
      }

      if (skippedBrokenEntry) {
        entry = undo();
        continue;
      }
      return true;
    }
    return false;
  }, [
    undo,
    replay,
    layers,
    onBeforeCanvasMutation,
    layerRendererRef,
    restorePoppedUndoEntry,
    applyGpuStrokeHistory,
    markLayerDirty,
    compositeAndRender,
    updateThumbnail,
    syncGpuLayerForHistory,
    updateThumbnailWithSize,
  ]);

  const applyRedoStep = useCallback(async (): Promise<boolean> => {
    onBeforeCanvasMutation?.('history-redo');
    const clear = replay('redo');
    if (clear) return clear;
    const entry = redo();
    if (!entry) return false;

    if (entry.type === 'selection') {
      if (entry.after) {
        applySelectionSnapshot('redo', entry.after);
      }
      return true;
    }

    const poppedEntry = entry;
    const renderer = layerRendererRef.current;
    if (!renderer) {
      restorePoppedRedoEntry(poppedEntry);
      return false;
    }

    switch (entry.type) {
      case 'stroke': {
        const gpuApplied =
          entry.snapshotMode === 'gpu' &&
          (await applyGpuStrokeHistory?.(entry.entryId, 'redo', entry.layerId));
        if (entry.snapshotMode === 'gpu' && !gpuApplied) {
          logMoveSelectionPerfDiag('redo-cpu-write-start', {
            layerId: entry.layerId,
            entryId: entry.entryId,
            fallback: true,
            reason: applyGpuStrokeHistory ? 'gpu-apply-rejected' : 'gpu-apply-unavailable',
            bytes: entry.afterImage ? entry.afterImage.width * entry.afterImage.height * 4 : 0,
          });
        }
        if (gpuApplied) {
          if (entry.selectionAfter) {
            applySelectionSnapshot('redo', entry.selectionAfter);
          }
          renderStableFrame('redo');
          queueThumbnail('redo', entry.layerId);
          break;
        }

        if (!entry.afterImage) {
          console.error('[History] GPU redo rejected without a CPU afterImage; preserving entry', {
            layerId: entry.layerId,
            entryId: entry.entryId,
            snapshotMode: entry.snapshotMode,
          });
          restorePoppedRedoEntry(poppedEntry);
          return false;
        }

        const journal =
          entry.entryId.startsWith('image-placement-') && entry.snapshotRegion
            ? beginPixelEdit(entry.layerId, entry.snapshotRegion)
            : undefined;
        if (entry.snapshotRegion) {
          const { x, y } = entry.snapshotRegion;
          renderer.setLayerImageData(entry.layerId, entry.afterImage, x, y);
        } else {
          renderer.setLayerImageData(entry.layerId, entry.afterImage);
        }
        if (entry.selectionAfter) {
          applySelectionSnapshot('redo', entry.selectionAfter);
        }
        if (entry.entryId.startsWith('image-placement-') && entry.snapshotRegion)
          uploadPlacement(entry.layerId, entry.snapshotRegion, { markLayerDirty, clearRuntime });
        else markLayerDirty(entry.layerId);
        journal?.(entry.afterImage);
        renderStableFrame('redo');
        queueThumbnail('redo', entry.layerId);
        break;
      }
      case 'transform': {
        const gpuLayer =
          entry.layers.length === 1 || entry.layers.every((l) => l.gpuOnly)
            ? entry.layers[0]
            : null;
        const group =
          entry.layers.length > 1 && gpuLayer
            ? entry.layers.map((l) => ({
                layerId: l.layerId,
                entryId: l.gpuOnly ? l.historyId! : '',
              }))
            : null;
        let gpuApplied = false;
        try {
          gpuApplied =
            entry.snapshotMode === 'gpu' &&
            !!gpuLayer &&
            (group
              ? group.every((l) => layers.some((existing) => existing.id === l.layerId)) &&
                !!(await applyGpuStrokeHistory?.(entry.entryId, 'redo', gpuLayer.layerId, group))
              : !!(await applyGpuStrokeHistory?.(entry.entryId, 'redo', gpuLayer.layerId)));
        } catch (error) {
          restorePoppedRedoEntry(entry);
          throw error;
        }
        if (!gpuApplied && gpuLayer?.gpuOnly) {
          restorePoppedRedoEntry(entry);
          console.error('GPU transform history unavailable', entry.entryId);
          return false;
        }
        if (gpuApplied && gpuLayer) {
          if (entry.selectionAfter) {
            applySelectionSnapshot('redo', entry.selectionAfter);
          }
          renderStableFrame('redo');
          for (const item of entry.layers) queueThumbnail('redo', item.layerId);
          break;
        }
        const appliedLayerIds: string[] = [];
        for (const layer of entry.layers) {
          if (!layers.some((candidate) => candidate.id === layer.layerId)) continue;
          if (!layer.afterImage) continue;
          renderer.setLayerImageData(layer.layerId, layer.afterImage);
          appliedLayerIds.push(layer.layerId);
        }
        if (appliedLayerIds.length <= 0) {
          break;
        }
        if (entry.selectionAfter) {
          applySelectionSnapshot('redo', entry.selectionAfter);
        }
        markLayerDirty(appliedLayerIds);
        renderStableFrame('redo');
        for (const layerId of appliedLayerIds) {
          queueThumbnail('redo', layerId);
        }
        break;
      }
      case 'layerProps':
        // Skipping an orphaned pixel step can expose a property step after the initial peek.
        if (!restorePoppedRedoEntry(entry)) return false;
        return replay('redo') ?? false;
      case 'resizeCanvas': {
        if (!entry.after) return false;
        const after = entry.after;
        renderer.resize(entry.after.width, entry.after.height);
        for (const layer of after.layers) {
          renderer.setLayerImageData(layer.layerId, layer.imageData);
        }

        useDocumentStore.setState({ width: after.width, height: after.height });
        useSelectionStore.getState().deselectAll();

        const docState = useDocumentStore.getState();
        renderStableFrame('redo');
        markLayerDirty(docState.layers.map((layer) => layer.id));
        for (const layer of docState.layers) {
          queueThumbnail('redo', layer.id, () =>
            updateThumbnailWithSize(layer.id, after.width, after.height)
          );
        }
        break;
      }
      case 'addLayer': {
        const addLayerEntry = entry;
        useDocumentStore.setState((state) => {
          const newLayers = [...state.layers];
          newLayers.splice(addLayerEntry.layerIndex, 0, addLayerEntry.layerMeta);
          return {
            layers: newLayers,
            activeLayerId: addLayerEntry.layerId,
            selectedLayerIds: [addLayerEntry.layerId],
            layerSelectionAnchorId: addLayerEntry.layerId,
          };
        });
        renderer.createLayer(addLayerEntry.layerId, {
          visible: addLayerEntry.layerMeta.visible,
          opacity: addLayerEntry.layerMeta.opacity,
          blendMode: addLayerEntry.layerMeta.blendMode,
          isBackground: addLayerEntry.layerMeta.isBackground,
        });
        if (addLayerEntry.placement) {
          const { pixels, x, y } = addLayerEntry.placement;
          renderer.setLayerImageData(entry.layerId, pixels, x, y);
          uploadPlacement(
            entry.layerId,
            { x, y, width: pixels.width, height: pixels.height },
            { markLayerDirty, clearRuntime },
            true
          );
          requestRecoveryCheckpoint();
        } else if (addLayerEntry.imageData) {
          renderer.setLayerImageData(addLayerEntry.layerId, addLayerEntry.imageData);
        }
        renderer.setLayerOrder(useDocumentStore.getState().layers.map((l) => l.id));
        renderStableFrame('redo');
        if (!addLayerEntry.placement) markLayerDirty(addLayerEntry.layerId);
        queueThumbnail('redo', addLayerEntry.layerId);
        break;
      }
      case 'removeLayer': {
        const { removeLayer } = useDocumentStore.getState();
        renderer.removeLayer(entry.layerId);
        removeLayer(entry.layerId);
        renderStableFrame('redo');
        markLayerDirty(entry.layerId);
        break;
      }
      case 'removeLayers': {
        const removeLayersEntry = entry;
        const removeIds = new Set(removeLayersEntry.layers.map((layer) => layer.layerId));
        useDocumentStore.setState((state) => ({
          layers: state.layers.filter((layer) => !removeIds.has(layer.id)),
          activeLayerId: removeLayersEntry.afterSelection.activeLayerId,
          selectedLayerIds: [...removeLayersEntry.afterSelection.selectedLayerIds],
          layerSelectionAnchorId: removeLayersEntry.afterSelection.layerSelectionAnchorId,
        }));
        for (const layer of removeLayersEntry.layers) {
          renderer.removeLayer(layer.layerId);
        }
        renderer.setLayerOrder(useDocumentStore.getState().layers.map((l) => l.id));
        renderStableFrame('redo');
        markLayerDirty(removeLayersEntry.layers.map((layer) => layer.layerId));
        break;
      }
      case 'mergeLayers': {
        const mergeLayersEntry = entry;
        const removeIds = new Set(mergeLayersEntry.removedLayers.map((layer) => layer.layerId));
        useDocumentStore.setState((state) => {
          const mergedLayers = state.layers
            .filter((layer) => !removeIds.has(layer.id))
            .map((layer) =>
              layer.id === mergeLayersEntry.targetLayerId
                ? { ...mergeLayersEntry.targetAfterMeta }
                : layer
            );
          return {
            layers: mergedLayers,
            activeLayerId: mergeLayersEntry.afterSelection.activeLayerId,
            selectedLayerIds: [...mergeLayersEntry.afterSelection.selectedLayerIds],
            layerSelectionAnchorId: mergeLayersEntry.afterSelection.layerSelectionAnchorId,
          };
        });

        for (const layer of mergeLayersEntry.removedLayers) {
          renderer.removeLayer(layer.layerId);
        }
        renderer.updateLayer(mergeLayersEntry.targetLayerId, {
          visible: mergeLayersEntry.targetAfterMeta.visible,
          opacity: mergeLayersEntry.targetAfterMeta.opacity,
          blendMode: mergeLayersEntry.targetAfterMeta.blendMode,
          isBackground: mergeLayersEntry.targetAfterMeta.isBackground,
        });
        renderer.setLayerImageData(
          mergeLayersEntry.targetLayerId,
          mergeLayersEntry.targetAfterImage
        );
        renderer.setLayerOrder(mergeLayersEntry.afterOrder);
        renderStableFrame('redo');
        markLayerDirty([
          mergeLayersEntry.targetLayerId,
          ...mergeLayersEntry.removedLayers.map((layer) => layer.layerId),
        ]);
        queueThumbnail('redo', mergeLayersEntry.targetLayerId);
        break;
      }
    }

    return true;
  }, [
    redo,
    replay,
    onBeforeCanvasMutation,
    layerRendererRef,
    restorePoppedRedoEntry,
    applyGpuStrokeHistory,
    layers,
    markLayerDirty,
    compositeAndRender,
    updateThumbnail,
    updateThumbnailWithSize,
  ]);

  const enqueue = useCallback(
    (fn: () => Promise<boolean>, direction?: 'undo' | 'redo') => {
      // Only an idle layer property step can finish synchronously without overtaking a write.
      if (direction && layerRendererRef.current && !waitForCanvasEdits(layerRendererRef)) {
        const history = useHistoryStore.getState();
        const stack = direction === 'undo' ? history.undoStack : history.redoStack;
        if (
          stack[stack.length - 1]?.type === 'layerProps' &&
          !clearRuntime?.busy() &&
          !selectionCommitInProgress()
        ) {
          return fn();
        }
      }
      return orderCanvasEdit(
        layerRendererRef,
        async () => {
          const epoch = getDocumentSessionEpoch();
          const renderer = layerRendererRef.current;
          if (clearRuntime) await clearRuntime.finish();
          if (epoch !== getDocumentSessionEpoch() || renderer !== layerRendererRef.current)
            return false;
          return fn();
        },
        false
      );
    },
    [layerRendererRef, clearRuntime]
  );
  const handleUndo = useCallback(() => {
    const startedAt = performance.now();
    operationStartedAtRef.current.undo = startedAt;
    logMoveSelectionPerfDiag('undo-start');
    return enqueue(applyUndoStep, 'undo').finally(() => {
      logMoveSelectionPerfPhaseEnd('undo-end', startedAt);
    });
  }, [applyUndoStep, enqueue]);

  const handleRedo = useCallback(() => {
    const startedAt = performance.now();
    operationStartedAtRef.current.redo = startedAt;
    logMoveSelectionPerfDiag('redo-start');
    return enqueue(applyRedoStep, 'redo').finally(() => {
      logMoveSelectionPerfPhaseEnd('redo-end', startedAt);
    });
  }, [applyRedoStep, enqueue]);

  const jumpToHistoryIndex = useCallback(
    (targetIndex: number): Promise<boolean> =>
      enqueue(async () => {
        if (!Number.isInteger(targetIndex)) return false;

        const getCurrentIndex = (): number => useHistoryStore.getState().undoStack.length - 1;
        const getMaxIndex = (): number => {
          const state = useHistoryStore.getState();
          return state.undoStack.length + state.redoStack.length - 1;
        };

        const clampedTarget = Math.max(-1, Math.min(targetIndex, getMaxIndex()));
        let currentIndex = getCurrentIndex();
        if (clampedTarget === currentIndex) return true;

        if (clampedTarget < currentIndex) {
          while (currentIndex > clampedTarget) {
            const applied = await applyUndoStep();
            if (!applied) return false;
            const nextIndex = getCurrentIndex();
            if (nextIndex === currentIndex) return false;
            currentIndex = nextIndex;
          }
          return true;
        }

        while (currentIndex < clampedTarget) {
          const applied = await applyRedoStep();
          if (!applied) return false;
          const nextIndex = getCurrentIndex();
          if (nextIndex === currentIndex) return false;
          currentIndex = nextIndex;
        }
        return true;
      }),
    [applyRedoStep, applyUndoStep, enqueue]
  );

  return {
    handleUndo,
    handleRedo,
    jumpToHistoryIndex,
  };
}
