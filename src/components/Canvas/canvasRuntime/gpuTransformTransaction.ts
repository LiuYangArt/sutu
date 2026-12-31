import { StaleTransformSource } from '../freeTransform/transformSourceLease';
import type { GpuCanvasRenderer, GpuStrokeHistoryStore } from '@/gpu';
import { bucketTransformCellsByTiles } from '@/gpu/layers/gpuCanvasRendererTransform';
import { useHistoryStore } from '@/stores/history';
import { trackCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import type { FreeTransformGpuCommitPayload } from '../freeTransform/types';
import { GPU_TILE_SIZE } from './shared';

type Tile = { x: number; y: number };
export interface TransformSync {
  gpuHistoryEnabled?: boolean;
  trackPendingGpuCpuSyncTiles?: (id: string, tiles: Tile[]) => void;
  schedulePendingGpuCpuSync?: (id: string) => void;
}

export async function commitOwnedTransform(
  params: FreeTransformGpuCommitPayload,
  gpu: GpuCanvasRenderer,
  store: GpuStrokeHistoryStore | null,
  ctx: CanvasRenderingContext2D,
  sync: TransformSync,
  reserved = false
): Promise<'cpu' | 'gpu' | 'noop'> {
  const { transaction: tx, transform, layerId } = params;
  const { trackPendingGpuCpuSyncTiles: track, schedulePendingGpuCpuSync: schedule } = sync;
  if (
    !tx ||
    !transform.ownedGpuSource ||
    !store ||
    !sync.gpuHistoryEnabled ||
    !track ||
    !schedule ||
    !transform.dirtyRect
  )
    return 'cpu';
  if (!reserved && tx.isCurrent && !tx.isCurrent())
    throw new StaleTransformSource('GPU source unavailable before reservation');
  const { entryId, selectionBounds: b } = tx;
  const tiles = gpu.getTilesForRect(transform.dirtyRect);
  const buckets = bucketTransformCellsByTiles({ transform, tiles, tileSize: GPU_TILE_SIZE });
  const planned = tiles.filter((t) => buckets.has(t.x + '_' + t.y));
  const expectedBytes = planned.length * store.getBytesPerTileSnapshot() * 2;
  if (!expectedBytes || expectedBytes > store.getStats().budgetBytes) return 'cpu';
  if (!reserved) {
    useHistoryStore
      .getState()
      .removeEntriesById(store.evictOldestCommittedUntilFits(expectedBytes));
    if (store.beginStroke(entryId, layerId, { expectedBytes }) !== 'gpu') return 'cpu';
  }
  const lease = tx.leases?.get(layerId);
  const assertCurrent = () => {
    if (tx.isCurrent && !tx.isCurrent())
      throw new StaleTransformSource('GPU target changed during transform');
  };
  let written: Tile[] = [];
  const rollback = async () => {
    if (written.length && (!lease || lease.ownsPixels())) {
      const before = store.applyActiveStroke(entryId, 'undo') ?? store.apply(entryId, 'undo');
      if (!before || before.tiles.length !== written.length)
        throw new Error('Transform rollback unavailable');
      const restored = gpu.applyHistoryTiles(before);
      if (restored.length !== written.length) throw new Error('Transform rollback incomplete');
      lease?.acceptOwnWrite();
      await gpu.readbackTilesToLayer({
        layerId,
        tiles: restored,
        targetCtx: ctx,
        shouldAbort: () => !!lease && !lease.ownsPixels(),
      });
    }
    store.discardStroke(entryId);
  };
  try {
    assertCurrent();
    const priorBytes = store.getStats().usedBytes;
    written = gpu.commitTransform({ layerId, transform, historyCapture: { entryId, store } });
    const historyBytes = store.getStats().usedBytes - priorBytes;
    lease?.acceptOwnWrite();
    if (!written.length) {
      store.discardStroke(entryId);
      return 'noop';
    }
    if (
      written.length !== planned.length ||
      !written.every((tile, i) => tile.x === planned[i]?.x && tile.y === planned[i]?.y)
    )
      throw new Error('Transform write coverage mismatch');
    const changed = await store.verifyTransform(entryId, written);
    assertCurrent();
    if (!changed) {
      await rollback();
      return 'noop';
    }
    const foreground: Tile[] = [],
      background: Tile[] = [];
    for (const tile of written) {
      const x = tile.x * GPU_TILE_SIZE,
        y = tile.y * GPU_TILE_SIZE;
      (b &&
      x < b.x + b.width &&
      y < b.y + b.height &&
      x + GPU_TILE_SIZE > b.x &&
      y + GPU_TILE_SIZE > b.y
        ? foreground
        : background
      ).push(tile);
    }
    if (foreground.length)
      await gpu.readbackTilesToLayer({
        layerId,
        tiles: foreground,
        targetCtx: ctx,
        shouldAbort: () => !!tx.isCurrent && !tx.isCurrent(),
      });
    assertCurrent();
    tx.metrics = { historyBytes, foreground: foreground.length, background: background.length };
    tx.result = {
      mode: 'gpu',
      tiles: written,
      rollback,
      publish() {
        store.finalizeStroke(entryId);
      },
      track() {
        trackCanvasDirtyTiles(layerId, written, GPU_TILE_SIZE);
        if (background.length) {
          track(layerId, background);
          schedule(layerId);
        }
      },
    };
    return 'gpu';
  } catch (error) {
    await rollback();
    throw error;
  }
}

export async function commitTransformGroup(
  params: FreeTransformGpuCommitPayload,
  gpu: GpuCanvasRenderer,
  store: GpuStrokeHistoryStore | null,
  context: (id: string) => CanvasRenderingContext2D | undefined,
  sync: TransformSync
): Promise<'cpu' | 'gpu'> {
  const { group, transaction: tx } = params;
  if (
    !group?.length ||
    !tx ||
    !store ||
    !sync.gpuHistoryEnabled ||
    !sync.trackPendingGpuCpuSyncTiles ||
    !sync.schedulePendingGpuCpuSync
  )
    return 'cpu';
  const children = group.map((transform, index) => {
    const ctx = context(transform.layerId);
    if (!ctx || !transform.dirtyRect || !gpu.ensureTransformSource(transform)) return null;
    const tiles = gpu.getTilesForRect(transform.dirtyRect);
    const buckets = bucketTransformCellsByTiles({ transform, tiles, tileSize: GPU_TILE_SIZE });
    const bytes =
      tiles.filter((t) => buckets.has(t.x + '_' + t.y)).length *
      store.getBytesPerTileSnapshot() *
      2;
    const transaction: NonNullable<FreeTransformGpuCommitPayload['transaction']> = {
      entryId: tx.entryId + '/' + index,
      prepareCpu: tx.prepareCpu,
      leases: tx.leases,
      isCurrent: tx.isCurrent,
    };
    return { ctx, transform, bytes, transaction };
  });
  if (children.some((child) => !child?.bytes)) return 'cpu';
  const bytes = children.reduce((n, c) => n + c!.bytes, 0);
  if (bytes > store.getStats().budgetBytes) return 'cpu';
  useHistoryStore.getState().removeEntriesById(store.evictOldestCommittedUntilFits(bytes));
  if (store.getStats().usedBytes + bytes > store.getStats().budgetBytes) return 'cpu';
  const reserved = new Set<string>();
  const results: NonNullable<typeof tx.result>[] = [];
  const rollback = async () => {
    const restored = await Promise.allSettled(results.map((r) => r.rollback()));
    for (const id of reserved) store.discardStroke(id);
    reserved.clear();
    results.length = 0;
    const failed = restored.find((r) => r.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  };
  try {
    for (const child of children) {
      const { transform, transaction, bytes } = child!;
      if (
        store.beginStroke(transaction.entryId, transform.layerId, { expectedBytes: bytes }) !==
        'gpu'
      ) {
        await rollback();
        return 'cpu';
      }
      reserved.add(transaction.entryId);
    }
    for (const child of children) {
      const { ctx, transform, transaction } = child!;
      reserved.delete(transaction.entryId);
      const mode = await commitOwnedTransform(
        { layerId: transform.layerId, transform, transaction, baseLayerCanvas: null },
        gpu,
        store,
        ctx,
        sync,
        true
      );
      if (mode !== 'gpu' || !transaction.result) {
        await rollback();
        return 'cpu';
      }
      results.push(transaction.result);
      if (tx.isCurrent && !tx.isCurrent())
        throw new StaleTransformSource('Transform group invalidated');
    }
    tx.result = {
      mode: 'gpu',
      tiles: results.flatMap((r) => r.tiles),
      publish: () => results.forEach((r) => r.publish()),
      track: () => results.forEach((r) => r.track()),
      rollback,
    };
    return 'gpu';
  } catch (error) {
    await rollback();
    throw error;
  }
}
