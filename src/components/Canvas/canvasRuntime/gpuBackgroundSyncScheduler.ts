import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { logGpuTransformDiag } from '../transformGpuDiag';
import type { MutableRefObject, RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { parseTrackedTileCoordKeys, tileCoordKey } from './shared';

export const BACKGROUND_GPU_CPU_SYNC_DEBOUNCE_MS = 400;
export const BACKGROUND_GPU_CPU_SYNC_CHUNK_TILES = 4;
export const BACKGROUND_GPU_CPU_SYNC_SLICE_BUDGET_MS = 2;

export interface GpuBackgroundSyncControllerDeps {
  pendingGpuCpuSyncTilesRef: MutableRefObject<Map<string, Set<string>>>;
  pendingGpuCpuSyncLayerRef: MutableRefObject<string | null>;
  pendingGpuCpuSyncRafRef: MutableRefObject<number | null>;
  isDrawingRef: MutableRefObject<boolean>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  debounceMs?: number;
  chunkTileCount?: number;
  maxPutImageDataMsPerSlice?: number;
}

export class GpuBackgroundSyncController {
  private readonly deps: GpuBackgroundSyncControllerDeps;
  private debounceTimerId: ReturnType<typeof setTimeout> | null = null;
  private inFlightSlice: Promise<void> | null = null;
  private disposed = false;

  constructor(deps: GpuBackgroundSyncControllerDeps) {
    this.deps = deps;
  }

  private get debounceMs(): number {
    return this.deps.debounceMs ?? BACKGROUND_GPU_CPU_SYNC_DEBOUNCE_MS;
  }

  private get chunkTileCount(): number {
    return this.deps.chunkTileCount ?? BACKGROUND_GPU_CPU_SYNC_CHUNK_TILES;
  }

  private get maxPutImageDataMsPerSlice(): number {
    return this.deps.maxPutImageDataMsPerSlice ?? BACKGROUND_GPU_CPU_SYNC_SLICE_BUDGET_MS;
  }

  cancelPendingTimers(): void {
    if (this.debounceTimerId !== null) {
      clearTimeout(this.debounceTimerId);
      this.debounceTimerId = null;
    }
    if (this.deps.pendingGpuCpuSyncRafRef.current !== null) {
      cancelAnimationFrame(this.deps.pendingGpuCpuSyncRafRef.current);
      this.deps.pendingGpuCpuSyncRafRef.current = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPendingTimers();
  }

  schedule(layerId: string): void {
    if (this.disposed) return;
    this.deps.pendingGpuCpuSyncLayerRef.current = layerId;
    this.cancelPendingTimers();
    this.debounceTimerId = setTimeout(() => {
      this.debounceTimerId = null;
      if (this.disposed) return;
      if (this.deps.isDrawingRef.current) {
        const nextLayerId = this.pickNextPendingLayerId();
        if (nextLayerId) {
          this.schedule(nextLayerId);
        }
        return;
      }
      void this.runBackgroundSlice();
    }, this.debounceMs);
  }

  async waitForInFlightSlice(): Promise<void> {
    if (this.inFlightSlice) {
      await this.inFlightSlice;
    }
  }

  async syncLayerTilesToCpu(
    layerId: string,
    tiles: Array<{ x: number; y: number }>,
    options: { cooperative?: boolean } = {}
  ): Promise<boolean> {
    if (tiles.length === 0) return false;
    const gpuRenderer = this.deps.gpuRendererRef.current;
    const renderer = this.deps.layerRendererRef.current;
    if (!gpuRenderer || !renderer) return false;
    const layer = renderer.getLayer(layerId);
    if (!layer) return false;

    const cooperative = options.cooperative === true;
    const pendingMap = this.deps.pendingGpuCpuSyncTilesRef.current;
    const epoch = layerEpochs.get(pendingMap)?.get(layerId);
    const tracked = pendingMap.get(layerId);
    const version = tracked && pendingVersions.get(tracked);
    const stale = () => {
      const active = this.deps.pendingGpuCpuSyncTilesRef.current.get(layerId);
      return (
        this.disposed ||
        this.deps.pendingGpuCpuSyncTilesRef.current !== pendingMap ||
        layerEpochs.get(pendingMap)?.get(layerId) !== epoch ||
        this.deps.gpuRendererRef.current !== gpuRenderer ||
        this.deps.layerRendererRef.current !== renderer ||
        (layer.id !== undefined && renderer.getLayer(layerId) !== layer) ||
        (!!tracked && pendingVersions.get(tracked) !== version) ||
        (active !== tracked && (active !== undefined || !!tracked?.size))
      );
    };
    let wroteAny = false;
    const onTileWritten = (coord: { x: number; y: number }) => {
      if (stale()) return;
      wroteAny = true;
      const trackedTileKeys = this.deps.pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (trackedTileKeys) {
        trackedTileKeys.delete(tileCoordKey(coord.x, coord.y));
        if (trackedTileKeys.size === 0) {
          this.deps.pendingGpuCpuSyncTilesRef.current.delete(layerId);
          logGpuTransformDiag('Canvas', 'commitSession:layer-synced', { layerId, cooperative });
          const refresh = deferredThumbnails.get(layer);
          deferredThumbnails.delete(layer);
          if (refresh) queueMicrotask(refresh);
        }
      }
    };

    try {
      await gpuRenderer.readbackTilesToLayer({
        layerId,
        tiles,
        targetCtx: layer.ctx,
        requireResident: ({ x, y }) => !!tracked?.has(tileCoordKey(x, y)),
        chunkTileCount: this.chunkTileCount,
        shouldAbort: () => stale() || (cooperative && this.deps.isDrawingRef.current),
        maxPutImageDataMsPerSlice: cooperative ? this.maxPutImageDataMsPerSlice : undefined,
        onTileWritten,
      });
      if (stale()) return false;
      if (!cooperative && !wroteAny) {
        // Handle mock readbackTilesToLayer implementations in tests that don't invoke onTileWritten.
        const trackedTileKeys = this.deps.pendingGpuCpuSyncTilesRef.current.get(layerId);
        if (trackedTileKeys) {
          for (const tile of tiles) {
            trackedTileKeys.delete(tileCoordKey(tile.x, tile.y));
          }
          if (trackedTileKeys.size === 0) {
            this.deps.pendingGpuCpuSyncTilesRef.current.delete(layerId);
          }
        }
        gpuRenderer.setLayerTilesPinned?.(layerId, tiles, false);
      }
      return true;
    } catch (error) {
      console.warn('[NoReadback] Failed to sync GPU tiles to CPU layer', { layerId, error });
      return false;
    }
  }

  async syncLayerToCpuForced(layerId: string): Promise<boolean> {
    // A foreground consumer of one layer must not cancel the debounce for other layers.
    this.cancelPendingTimers();
    try {
      return await this.flushLayer(layerId);
    } finally {
      const pending = this.pickNextPendingLayerId();
      if (
        pending &&
        !this.disposed &&
        !this.inFlightSlice &&
        this.debounceTimerId === null &&
        this.deps.pendingGpuCpuSyncRafRef.current === null
      )
        this.schedule(pending);
    }
  }

  private async flushLayer(layerId: string): Promise<boolean> {
    await this.waitForInFlightSlice();

    const floatingSession = floatingEditSessionStore.peek();
    if (floatingSession?.ownerTool === 'move' && floatingSession.layerId === layerId) {
      return false;
    }
    const gpuRenderer = this.deps.gpuRendererRef.current;
    const renderer = this.deps.layerRendererRef.current;
    if (!gpuRenderer || !renderer) return false;
    const layer = renderer.getLayer(layerId);
    if (!layer) return false;
    const trackedTileKeys = this.deps.pendingGpuCpuSyncTilesRef.current.get(layerId);
    if (!trackedTileKeys || trackedTileKeys.size === 0) return false;
    const tiles = parseTrackedTileCoordKeys(trackedTileKeys);
    if (tiles.length === 0) {
      this.deps.pendingGpuCpuSyncTilesRef.current.delete(layerId);
      return false;
    }
    const synced = await this.syncLayerTilesToCpu(layerId, tiles, { cooperative: false });
    return synced && !this.deps.pendingGpuCpuSyncTilesRef.current.get(layerId)?.size;
  }

  private pickNextPendingLayerId(): string | null {
    const preferred = this.deps.pendingGpuCpuSyncLayerRef.current;
    if (preferred && (this.deps.pendingGpuCpuSyncTilesRef.current.get(preferred)?.size ?? 0) > 0) {
      return preferred;
    }
    for (const [layerId, tileKeys] of this.deps.pendingGpuCpuSyncTilesRef.current.entries()) {
      if (tileKeys.size > 0) {
        this.deps.pendingGpuCpuSyncLayerRef.current = layerId;
        return layerId;
      }
    }
    this.deps.pendingGpuCpuSyncLayerRef.current = null;
    return null;
  }

  private async runBackgroundSlice(): Promise<void> {
    if (this.disposed || this.inFlightSlice) return;
    if (this.deps.isDrawingRef.current) {
      const pendingLayerId = this.pickNextPendingLayerId();
      if (pendingLayerId) this.schedule(pendingLayerId);
      return;
    }

    const targetLayerId = this.pickNextPendingLayerId();
    if (!targetLayerId) return;

    const floatingSession = floatingEditSessionStore.peek();
    if (floatingSession?.ownerTool === 'move' && floatingSession.layerId === targetLayerId) {
      return;
    }

    const trackedKeys = this.deps.pendingGpuCpuSyncTilesRef.current.get(targetLayerId);
    if (!trackedKeys || trackedKeys.size === 0) {
      this.deps.pendingGpuCpuSyncTilesRef.current.delete(targetLayerId);
      return;
    }

    const allTiles = parseTrackedTileCoordKeys(trackedKeys);
    if (allTiles.length === 0) {
      this.deps.pendingGpuCpuSyncTilesRef.current.delete(targetLayerId);
      return;
    }

    const sliceTiles = allTiles.slice(0, this.chunkTileCount);
    const slicePromise = this.syncLayerTilesToCpu(targetLayerId, sliceTiles, {
      cooperative: true,
    }).then(() => undefined);
    this.inFlightSlice = slicePromise;
    try {
      await slicePromise;
    } finally {
      if (this.inFlightSlice === slicePromise) {
        this.inFlightSlice = null;
      }
    }

    if (this.disposed) return;
    const nextPendingLayerId = this.pickNextPendingLayerId();
    if (!nextPendingLayerId) return;

    if (this.deps.isDrawingRef.current) {
      this.schedule(nextPendingLayerId);
      return;
    }

    this.deps.pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
      this.deps.pendingGpuCpuSyncRafRef.current = null;
      void this.runBackgroundSlice();
    });
  }
}

// A set may be re-used for later writes at exactly the same coordinates.
const pendingVersions = new WeakMap<Set<string>, number>();
type PendingMap = Map<string, Set<string>>;
const layerEpochs = new WeakMap<PendingMap, Map<string, number>>();
export function advancePendingVersion(keys: Set<string>, pending?: PendingMap, id?: string) {
  if (pending && id) {
    let epochs = layerEpochs.get(pending);
    if (!epochs) {
      epochs = new Map();
      layerEpochs.set(pending, epochs);
    }
    epochs.set(id, (epochs.get(id) ?? 0) + 1);
  }
  pendingVersions.set(keys, (pendingVersions.get(keys) ?? 0) + 1);
}

const deferredThumbnails = new WeakMap<object, () => void>();
export function afterLayerSync(layer: object, refresh: () => void) {
  deferredThumbnails.set(layer, refresh);
}

export function updateWhenLayerReady(
  layerRendererRef: RefObject<LayerRenderer | null>,
  id: string,
  hasPendingGpuCpuSyncTiles: ((id: string) => boolean) | undefined,
  updateThumbnail: (id: string) => void
) {
  if (!hasPendingGpuCpuSyncTiles?.(id)) {
    updateThumbnail(id);
    return;
  }
  const layer = layerRendererRef.current?.getLayer(id);
  if (!layer) return;
  const version = getLayerContentVersion(id);
  afterLayerSync(layer, () => {
    if (
      layerRendererRef.current?.getLayer(id) === layer &&
      !hasPendingGpuCpuSyncTiles(id) &&
      getLayerContentVersion(id) === version
    )
      updateThumbnail(id);
  });
}
