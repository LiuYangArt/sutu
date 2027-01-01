import { rendererDeviceLost } from '@/gpu/layers/rendererDeviceLifetime';
import { useRef, type RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu/layers/GpuCanvasRenderer';
import type { GpuStrokeHistoryStore } from '@/gpu/layers/GpuStrokeHistoryStore';
import { useDocumentStore } from '@/stores/document';
import { useFileStore } from '@/stores/file';
import { useHistoryStore } from '@/stores/history';
import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { useToolStore } from '@/stores/tool';
import { isGpuHistoryPathAvailable } from '../gpuLayerStackPolicy';
import type { UseLayerOperationsParams } from '../layerOperations/types';
import { GPU_TILE_SIZE } from './shared';
import { clearTiles } from '../layerOperations/clearSelectionCpu';

type Tile = { x: number; y: number };
type ClearRuntime = NonNullable<UseLayerOperationsParams['clearRuntime']>;
interface Inputs {
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuStrokeHistoryStoreRef: RefObject<GpuStrokeHistoryStore | null>;
  layerRendererRef: UseLayerOperationsParams['layerRendererRef'];
  pendingGpuCpuSyncTilesRef: RefObject<Map<string, Set<string>>>;
  pendingGpuHistoryEntryIdRef: RefObject<string | null>;
  gpuDisplayActive: boolean;
  gpuHistoryEnabled: boolean;
  getLayerRevision: (id: string) => number;
  trackPendingGpuCpuSyncTiles: (id: string, tiles: Tile[]) => void;
  schedulePendingGpuCpuSync: (id: string) => void;
  finishCurrentStroke: () => Promise<void>;
  strokeStateRef: RefObject<string>;
  isDrawingRef: RefObject<boolean>;
  hasFloatingSelectionSessionRef: RefObject<() => boolean>;
  activeGpuGradientPreviewRef: RefObject<unknown>;
  activeGpuTransformPreviewRef: RefObject<unknown>;
}

const stats = { counts: {} as Record<string, number>, historyBytes: 0, uploadBytes: 0, tiles: 0 };
export function clearStats() {
  return { ...stats, counts: { ...stats.counts } };
}
function count(reason: string): false {
  stats.counts[reason] = (stats.counts[reason] ?? 0) + 1;
  return false;
}

export function useCanvasGpuSelectionClear(inputs: Inputs): ClearRuntime {
  const latest = useRef(inputs);
  latest.current = inputs;
  function target(id: string) {
    const p = latest.current;
    const gpu = p.gpuRendererRef.current;
    const doc = useDocumentStore.getState();
    if (
      !p.gpuDisplayActive ||
      !gpu ||
      doc.activeLayerId !== id ||
      !doc.layers.some((item) => item.id === id && item.visible) ||
      p.activeGpuGradientPreviewRef.current ||
      p.activeGpuTransformPreviewRef.current ||
      !gpu.hasLayerBaseline(id, p.getLayerRevision(id))
    )
      return null;
    return gpu;
  }
  const track = (id: string, tiles: Tile[]) => {
    const p = latest.current;
    p.trackPendingGpuCpuSyncTiles(id, tiles);
    p.schedulePendingGpuCpuSync(id);
    useFileStore.getState().invalidateWebDraftLayerExportCache(id);
  };
  return {
    finish: async () => {
      const { finishCurrentStroke, strokeStateRef, layerRendererRef } = latest.current;
      const epoch = getDocumentSessionEpoch();
      await finishCurrentStroke();
      while (strokeStateRef.current === 'starting' || strokeStateRef.current === 'finishing') {
        if (!layerRendererRef.current || getDocumentSessionEpoch() !== epoch) return;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    },
    busy: () => {
      const p = latest.current;
      return (
        rendererDeviceLost(p.gpuRendererRef.current) ||
        p.strokeStateRef.current !== 'idle' ||
        !!p.isDrawingRef.current ||
        !!p.hasFloatingSelectionSessionRef.current?.()
      );
    },
    upload: (id, tiles, fresh = false) => {
      useFileStore.getState().invalidateWebDraftLayerExportCache(id);
      const p = latest.current;
      const gpu = fresh ? p.gpuRendererRef.current : target(id);
      const layer = p.layerRendererRef.current?.getLayer(id);
      if (!gpu || !layer || p.pendingGpuCpuSyncTilesRef.current?.get(id)?.size) return false;
      if (fresh) {
        const revision = p.getLayerRevision(id);
        if (
          !p.gpuDisplayActive ||
          rendererDeviceLost(gpu) ||
          useDocumentStore.getState().activeLayerId !== id ||
          gpu.hasLayerBaseline(id, revision)
        )
          return false;
        gpu.syncEmptyLayer(id, revision);
      }
      gpu.syncLayerTilesFromCanvas(id, layer.canvas, tiles);
      return true;
    },
    commit: ({ id, entryId, mask, revision, region, valid, binary }) => {
      if (!binary) return count('partial');
      const p = latest.current;
      if (
        !p.gpuHistoryEnabled ||
        !isGpuHistoryPathAvailable({
          gpuDisplayActive: p.gpuDisplayActive,
          currentTool: useToolStore.getState().currentTool,
        })
      )
        return count('policy');
      const gpu = target(id);
      const history = p.gpuStrokeHistoryStoreRef.current;
      if (!gpu || !history || p.pendingGpuHistoryEntryIdRef.current) return count('unavailable');
      const result = gpu.commitSelectionClear({
        layerId: id,
        entryId,
        mask,
        revision,
        region,
        history,
        coords: clearTiles(region, GPU_TILE_SIZE),
        pending: p.pendingGpuCpuSyncTilesRef.current?.get(id),
        valid: () =>
          valid() && target(id) === gpu && p.gpuStrokeHistoryStoreRef.current === history,
        track: (tiles) => track(id, tiles),
        publish: () =>
          useHistoryStore.getState().pushStroke({ layerId: id, entryId, snapshotMode: 'gpu' }),
        published: () => {
          const stack = useHistoryStore.getState().undoStack;
          const last = stack[stack.length - 1];
          return last?.type === 'stroke' && last.entryId === entryId;
        },
      });
      if (typeof result === 'string') return count(result);
      count('gpu');
      stats.uploadBytes += result.uploadBytes;
      stats.historyBytes += result.expectedBytes;
      stats.tiles += result.coords.length;
      return result.coords;
    },
    replay: (id, key, direction) => {
      const p = latest.current;
      const gpu = p.gpuRendererRef.current;
      const snapshot = p.gpuStrokeHistoryStoreRef.current?.apply(key, direction);
      if (!gpu || !snapshot || snapshot.layerId !== id || !snapshot.tiles.length) return null;
      const tiles = gpu.applyHistoryTiles(snapshot);
      if (tiles.length !== snapshot.tiles.length) throw Error('Incomplete GPU clear replay ' + key);
      track(id, tiles);
      return {
        tiles,
        sync:
          !p.gpuDisplayActive ||
          !useDocumentStore.getState().layers.some((l) => l.id === id && l.visible),
      };
    },
  };
}
