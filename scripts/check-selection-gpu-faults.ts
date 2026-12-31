import { GpuCanvasRenderer } from '../src/gpu/layers/GpuCanvasRenderer';
import { GpuStrokeHistoryStore } from '../src/gpu/layers/GpuStrokeHistoryStore';
import {
  GpuBackgroundSyncController,
  advancePendingVersion,
} from '../src/components/Canvas/canvasRuntime/gpuBackgroundSyncScheduler';
import { LayerRenderer } from '../src/utils/layerRenderer';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
} from '../src/stores/compactSelectionMask';
import { clearTiles } from '../src/components/Canvas/layerOperations/clearSelectionCpu';

function assert(ok: unknown, why: string) {
  if (!ok) throw Error(why);
}
export async function run() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter) throw Error('Expected hardware WebGPU');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.onuncapturederror = (e) => errors.push(e.error.message);
  const n = 1536,
    opts = { width: n, height: n, tileSize: 512, layerFormat: 'rgba8unorm' as const };
  const gpu = new GpuCanvasRenderer(device, document.createElement('canvas'), opts);
  const renderer = new LayerRenderer(n, n),
    id = 'A',
    layer = renderer.createLayer(id);
  layer.ctx.fillStyle = '#204060';
  layer.ctx.fillRect(0, 0, n, n);
  gpu.syncLayerFromCanvas(id, layer.canvas, 1);
  const region = { x: 100, y: 100, width: 800, height: 800 };
  const mask = createLazySelectionImageData(
    createCompactSelectionMask(n, n, region, new Uint8Array(800 ** 2).fill(255))
  );
  const coords = clearTiles(region, 512);
  const history = new GpuStrokeHistoryStore({ ...opts, device, budgetBytes: 64 * 1024 ** 2 });
  const map = new Map<string, Set<string>>();
  const sync = new GpuBackgroundSyncController({
    layerRendererRef: { current: renderer },
    gpuRendererRef: { current: gpu },
    pendingGpuCpuSyncTilesRef: { current: map },
    pendingGpuCpuSyncLayerRef: { current: id },
    pendingGpuCpuSyncRafRef: { current: null },
    isDrawingRef: { current: false },
  });
  const track = (tiles: typeof coords) => {
    const keys = map.get(id) ?? new Set<string>();
    map.set(id, keys);
    advancePendingVersion(keys, map, id);
    tiles.forEach((c) => keys.add(c.x + ',' + c.y));
    gpu.setLayerTilesPinned(id, tiles, true);
  };
  const commit = (key: string, fault = '') => {
    let published = false;
    return gpu.commitSelectionClear({
      layerId: id,
      entryId: key,
      history,
      mask,
      revision: 1,
      region,
      coords,
      pending: map.get(id),
      valid: () => fault !== 'stale',
      track,
      publish: () => {
        if (fault === 'publish') throw Error('Injected publish');
        published = true;
      },
      published: () => published,
    });
  };
  const pixel = async (x: number, y: number) =>
    Array.from((await gpu.sampleLayerPixel(id, x, y))!).join();
  const cpu = (x: number, y: number) => layer.ctx.getImageData(x, y, 1, 1).data.join();
  const original = '32,64,96,255',
    blank = '0,0,0,0';
  const bytes = 8 * 1024 ** 2;
  history.setBudgetBytes(bytes - 1);
  assert(commit('oversize') === 'oversize', 'single request oversize');
  history.setBudgetBytes(bytes);
  for (const fault of ['captureBeforeTile', 'captureAfterTile', 'stale', 'publish']) {
    const originalMethod = history[fault as 'captureBeforeTile'];
    if (originalMethod) history[fault as 'captureBeforeTile'] = () => false;
    let caught = false;
    try {
      commit('fail', fault);
    } catch (e) {
      caught = String(e).includes(
        fault === 'publish' ? 'Injected publish' : fault === 'stale' ? 'Stale' : 'capture failed'
      );
    } finally {
      if (originalMethod) history[fault as 'captureBeforeTile'] = originalMethod;
    }
    assert(
      caught && !history.getUsedBytes() && !history.getStats().activeStrokeCount,
      fault + ' active'
    );
    assert((await pixel(500, 500)) === original, fault + ' pixels');
    if (fault === 'publish') {
      assert(map.get(id)?.size === 4, 'restore pending');
      await sync.syncLayerToCpuForced(id);
    }
    assert(map.size === 0 && cpu(500, 500) === original, fault + ' sync');
  }
  console.log('PASS D7 Before, After, stale, rollback, recovery');
  gpu.setResidencyBudgetBytes(1024 ** 2);
  gpu.setResidencyBudgetBytes(16 * 1024 ** 2);
  const restored = commit('restore');
  assert(typeof restored !== 'string' && restored.coords.length === 4, 'cold restore');
  assert(commit('denied') === 'budget' && history.getUsedBytes() === bytes, 'remaining budget');
  assert((await pixel(500, 500)) === blank, 'resident clear');
  track(gpu.applyHistoryTiles(history.apply('restore', 'undo')!));
  await sync.syncLayerToCpuForced(id);
  assert(cpu(500, 500) === original, 'old history retained');
  history.clear();
  console.log('PASS D4/D5 oversize, remaining budget, eviction restore');
  // Seed two GPU-only writes, one outside the delete. Start an old readback before submitting.
  const store = (
    gpu as unknown as { layerStore: import('../src/gpu/layers/GpuLayerStore').GpuLayerStore }
  ).layerStore;
  const pin = coords[0]!;
  store.setTilePinned(id, pin, true);
  let stale = false;
  try {
    commit('pre-pinned', 'stale');
  } catch (error) {
    stale = String(error).includes('Stale');
  }
  assert(
    stale &&
      store.isTilePinned(id, pin) &&
      coords.slice(1).every((c) => !store.isTilePinned(id, c)),
    'temporary pins'
  );
  store.setTilePinned(id, pin, false);
  gpu.setSelectionMask(null);
  const rebound = commit('rebind');
  assert(typeof rebound !== 'string' && rebound.uploadBytes > 0, 'preview rebind');
  assert((await pixel(99, 99)) === original && (await pixel(100, 100)) === blank, 'mask origin');
  track(gpu.applyHistoryTiles(history.apply('rebind', 'undo')!));
  await sync.syncLayerToCpuForced(id);
  history.clear();
  console.log('PASS D5/D7 preview rebind, original pin retained');
  const painted = [
    { x: 0, y: 0 },
    { x: 2, y: 2 },
  ];
  for (const coord of painted)
    device.queue.writeTexture(
      { texture: store.ensureTileResident(id, coord, layer.canvas)!.texture, origin: [200, 200] },
      new Uint8Array([255, 0, 0, 255]),
      {},
      [1, 1]
    );
  track(painted);
  const old = sync.syncLayerTilesToCpu(id, painted);
  assert(typeof commit('race') !== 'string', 'race commit');
  assert(!(await old) && map.get(id)?.size === 5, 'stale readback retained');
  assert(
    (await pixel(200, 200)) === blank && (await pixel(1224, 1224)) === '255,0,0,255',
    'new pixels'
  );
  const exportImage = await gpu.readbackLayerExport({ layerId: id });
  assert(
    exportImage.data[(200 * n + 200) * 4 + 3] === 0 &&
      exportImage.data[(1224 * n + 1224) * 4] === 255,
    'immediate export'
  );
  await sync.syncLayerTilesToCpu(id, [{ x: 0, y: 0 }]);
  assert(map.get(id)?.size === 4, 'slice');
  track(gpu.applyHistoryTiles(history.apply('race', 'undo')!));
  await sync.syncLayerToCpuForced(id);
  assert(cpu(200, 200) === '255,0,0,255' && cpu(1224, 1224) === '255,0,0,255', 'mid-sync undo');
  track(gpu.applyHistoryTiles(history.apply('race', 'redo')!));
  await sync.syncLayerToCpuForced(id);
  assert(cpu(200, 200) === blank && cpu(1224, 1224) === '255,0,0,255' && !map.size, 'redo pixels');
  assert(
    coords.every((c) => !store.isTilePinned(id, c)),
    'pin leak'
  );
  const png = layer.canvas.toDataURL('image/png');
  const img = new Image();
  img.src = png;
  await img.decode();
  const copy = document.createElement('canvas');
  copy.width = n;
  copy.height = n;
  const ctx = copy.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  assert(
    ctx.getImageData(200, 200, 1, 1).data[3] === 0 &&
      ctx.getImageData(1224, 1224, 1, 1).data[0] === 255,
    'PNG reopen'
  );
  // A missing GPU-authoritative tile must not be silently acknowledged.
  map.set(id, new Set(['9,9']));
  let rejected = false;
  try {
    commit('missing');
  } catch (e) {
    rejected = String(e).includes('Missing pending');
  }
  assert(
    rejected && !(await sync.syncLayerTilesToCpu(id, [{ x: 9, y: 9 }])) && map.get(id)?.size === 1,
    'missing pending'
  );
  map.clear();
  history.clear();
  assert(!errors.length, errors.join());
  console.log(
    'PASS D3 GPU writes, stale readback, pending union, immediate export, sample, sliced undo/redo, PNG reopen'
  );
  sync.cancelPendingTimers();
  history.clear();
  device.destroy();
  await device.lost;
  let lost = false;
  try {
    commit('lost');
  } catch (e) {
    lost = String(e).includes('device loss');
  }
  assert(lost && !history.getUsedBytes(), 'device loss');
  console.log('PASS D7 isolated device destruction');
}
