import { expect, it, vi } from 'vitest';
import type { GpuCanvasRenderer, GpuStrokeHistoryStore, GpuTransformRenderParams } from '@/gpu';
import { commitOwnedTransform, commitTransformGroup } from './gpuTransformTransaction';
import { syncTransformBase } from './transformBaseSync';
import { warpIndices } from '@/gpu/layers/gpuWarpMeshRenderer';
import type { FreeTransformGpuCommitPayload } from '../freeTransform/types';
function harness() {
  const tiles = [
    { x: 0, y: 0 },
    { x: 3, y: 0 },
  ];
  const transform = {
    layerId: 'a',
    sourceId: 'a',
    sourceCanvas: null,
    ownedGpuSource: true,
    moveSourceSelectionAndHole: true,
    sourceBoundsSpace: 'canvas',
    sourceBounds: { left: 5, top: 5, right: 21, bottom: 21 },
    dirtyRect: { left: 5, top: 5, right: 1650, bottom: 21 },
    cells: [{ destinationQuad: [1600, 5, 1616, 5, 1616, 21, 1600, 21] }],
  } as unknown as GpuTransformRenderParams;
  const store = {
    getBytesPerTileSnapshot: () => 1,
    getStats: () => ({ budgetBytes: 10, usedBytes: 0 }),
    evictOldestCommittedUntilFits: () => [],
    beginStroke: vi.fn(() => 'gpu'),
    verifyTransform: vi.fn(async () => true),
    applyActiveStroke: vi.fn(() => ({ tiles })),
    discardStroke: vi.fn(),
    finalizeStroke: vi.fn(),
  };
  const gpu = {
    getTilesForRect: () => [tiles[0], { x: 1, y: 0 }, { x: 2, y: 0 }, tiles[1]],
    ensureTransformSource: () => true,
    commitTransform: vi.fn(() => tiles),
    readbackTilesToLayer: vi.fn(async () => {}),
    applyHistoryTiles: vi.fn(() => tiles),
  };
  const params: FreeTransformGpuCommitPayload = {
    transform,
    layerId: 'a',
    baseLayerCanvas: null,
    transaction: {
      entryId: 'doc',
      selectionBounds: { x: 1600, y: 5, width: 16, height: 16 },
      prepareCpu: vi.fn(),
    },
  };
  const sync = {
    gpuHistoryEnabled: true,
    trackPendingGpuCpuSyncTiles: vi.fn(),
    schedulePendingGpuCpuSync: vi.fn(),
  };
  const run = () =>
    commitOwnedTransform(
      params,
      gpu as unknown as GpuCanvasRenderer,
      store as unknown as GpuStrokeHistoryStore,
      {} as CanvasRenderingContext2D,
      sync
    );
  return { tiles, gpu, store, params, sync, run };
}
it('reserves only the disconnected source and destination and publishes once', async () => {
  const { tiles, gpu, store, params, sync, run } = harness();
  expect(await run()).toBe('gpu');
  expect(store.beginStroke).toHaveBeenCalledWith('doc', 'a', { expectedBytes: 4 });
  expect(gpu.readbackTilesToLayer).toHaveBeenCalledWith(
    expect.objectContaining({ tiles: [tiles[1]] })
  );
  expect(store.finalizeStroke).not.toHaveBeenCalled();
  params.transaction!.result!.publish();
  params.transaction!.result!.track();
  expect(store.finalizeStroke).toHaveBeenCalledOnce();
  expect(sync.trackPendingGpuCpuSyncTiles).toHaveBeenCalledWith('a', [tiles[0]]);
});
it('chooses compatibility before a rejected reservation writes', async () => {
  const { gpu, store, run } = harness();
  store.beginStroke.mockReturnValue('cpu');
  expect(await run()).toBe('cpu');
  expect(gpu.commitTransform).not.toHaveBeenCalled();
});
it.each(['readback', 'noop', 'snapshot'])('restores the original on %s failure', async (mode) => {
  const { gpu, store, run } = harness();
  if (mode === 'noop') store.verifyTransform.mockResolvedValue(false);
  else if (mode === 'readback')
    gpu.readbackTilesToLayer.mockRejectedValueOnce(new Error('readback'));
  else store.verifyTransform.mockRejectedValueOnce(new Error('snapshot'));
  if (mode === 'noop') expect(await run()).toBe('noop');
  else await expect(run()).rejects.toThrow(mode);
  expect(gpu.applyHistoryTiles).toHaveBeenCalledOnce();
  expect(store.discardStroke).toHaveBeenCalledOnce();
  expect(store.finalizeStroke).not.toHaveBeenCalled();
});
it('rolls back every group member if the second layer fails verification', async () => {
  const { params, gpu, store, sync } = harness();
  params.group = [params.transform, { ...params.transform, layerId: 'b' }];
  store.verifyTransform.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('injected'));
  await expect(
    commitTransformGroup(
      params,
      gpu as unknown as GpuCanvasRenderer,
      store as unknown as GpuStrokeHistoryStore,
      () => ({}) as CanvasRenderingContext2D,
      sync
    )
  ).rejects.toThrow('injected');
  expect(gpu.applyHistoryTiles).toHaveBeenCalledTimes(2);
  expect(store.discardStroke).toHaveBeenCalledTimes(2);
  expect(store.finalizeStroke).not.toHaveBeenCalled();
});
it('reuses base tiles until a write or eviction invalidates them', () => {
  let version = 0;
  const gpu = {
    getTransformLayerVersion: () => version,
    hasTransformTile: vi.fn(() => true),
    syncLayerTilesFromCanvas: vi.fn(() => version++),
  };
  const base = document.createElement('canvas');
  const sync = (n: number) =>
    syncTransformBase(
      gpu as unknown as GpuCanvasRenderer,
      'a',
      base,
      Array.from({ length: n }, (_, x) => ({ x, y: 0 }))
    );
  expect(sync(2)).toBe(2);
  expect(sync(2)).toBe(0);
  expect(sync(3)).toBe(1);
  gpu.hasTransformTile.mockReturnValueOnce(false);
  expect(sync(3)).toBe(1);
  version++;
  expect(sync(3)).toBe(3);
});
it('preserves the cell diagonal and switches to large indices before overflow', () => {
  expect([...warpIndices(1, 1)]).toEqual([0, 1, 2, 1, 3, 2]);
  expect(warpIndices(255, 255)).toBeInstanceOf(Uint16Array);
  expect(warpIndices(256, 255)).toBeInstanceOf(Uint32Array);
});

it('rejects the complete group before writing if the combined budget is insufficient', async () => {
  const { params, gpu, store, sync } = harness();
  params.group = [params.transform, { ...params.transform, layerId: 'b' }];
  store.getStats = () => ({ budgetBytes: 7, usedBytes: 0 });
  expect(
    await commitTransformGroup(
      params,
      gpu as unknown as GpuCanvasRenderer,
      store as unknown as GpuStrokeHistoryStore,
      () => ({}) as CanvasRenderingContext2D,
      sync
    )
  ).toBe('cpu');
  expect(store.beginStroke).not.toHaveBeenCalled();
  expect(gpu.commitTransform).not.toHaveBeenCalled();
});

it('releases the first reservation without writing when a later begin fails', async () => {
  const { params, gpu, store, sync } = harness();
  params.group = [params.transform, { ...params.transform, layerId: 'b' }];
  store.beginStroke.mockReturnValueOnce('gpu').mockReturnValueOnce('cpu');
  expect(
    await commitTransformGroup(
      params,
      gpu as unknown as GpuCanvasRenderer,
      store as unknown as GpuStrokeHistoryStore,
      () => ({}) as CanvasRenderingContext2D,
      sync
    )
  ).toBe('cpu');
  expect(store.discardStroke).toHaveBeenCalledWith('doc/0');
  expect(gpu.commitTransform).not.toHaveBeenCalled();
});

it('never rolls back a newer layer over a superseded GPU write', async () => {
  const { params, gpu, store, run } = harness();
  let current = true;
  params.transaction!.leases = new Map([
    ['a', { ownsPixels: () => current, current: () => current, acceptOwnWrite: vi.fn() }],
  ]);
  params.transaction!.isCurrent = () => current;
  store.verifyTransform.mockImplementationOnce(async () => {
    current = false;
    return true;
  });
  await expect(run()).rejects.toThrow('GPU target changed');
  expect(gpu.applyHistoryTiles).not.toHaveBeenCalled();
  expect(gpu.readbackTilesToLayer).not.toHaveBeenCalled();
  expect(store.discardStroke).toHaveBeenCalledWith('doc');
});
it('undoes only the written group member when a later layer becomes locked during verification', async () => {
  const { params, gpu, store, sync } = harness();
  let editable = true;
  params.group = [params.transform, { ...params.transform, layerId: 'b' }];
  params.transaction!.isCurrent = () => editable;
  store.verifyTransform.mockImplementationOnce(async () => {
    editable = false;
    return true;
  });
  await expect(
    commitTransformGroup(
      params,
      gpu as unknown as GpuCanvasRenderer,
      store as unknown as GpuStrokeHistoryStore,
      () => ({}) as CanvasRenderingContext2D,
      sync
    )
  ).rejects.toThrow('GPU target changed');
  expect(gpu.commitTransform).toHaveBeenCalledOnce();
  expect(gpu.applyHistoryTiles).toHaveBeenCalledOnce();
  expect(store.discardStroke).toHaveBeenCalledWith('doc/0');
  expect(store.discardStroke).toHaveBeenCalledWith('doc/1');
  expect(store.finalizeStroke).not.toHaveBeenCalled();
});
