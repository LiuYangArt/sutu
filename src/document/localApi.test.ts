import { trustedToolHost } from './trustedTools';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { createLocalApi } from './localApi';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { invalidateDocumentDevice } from './transactions';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { notePaintStrokeActive } from '@/stores/canvasContentActivity';
import { registerDocumentActions } from './actions';
import type { Authority } from '../../packages/contracts/access';

let host: Authority, now: number;
const inspect = { version: 1, op: 'document.inspect' };
const read = vi.fn(async () => ({ bytes: new Uint8Array([1, 2]), source: 'cpu' }));
beforeEach(() => {
  now = 10;
  host = {
    pluginId: 'test',
    trusted: true,
    generation: 1,
    declared: ['canvas:read', 'canvas:write'],
    granted: ['canvas:read', 'canvas:write'],
    capabilities: ['document.inspect', 'layer.snapshot', 'selection.clear'],
  };
  useDocumentStore.setState({
    width: 4,
    height: 4,
    activeLayerId: 'a',
    layers: [
      {
        id: 'a',
        name: 'A',
        type: 'raster',
        opacity: 50,
        visible: true,
        locked: false,
        blendMode: 'normal',
      },
    ],
  });
  useSelectionStore.getState().selectAll(4, 4);
  vi.stubGlobal('__getLayerImagePng', read);
});
afterEach(() => {
  vi.unstubAllGlobals();
  notePaintStrokeActive(false);
  read.mockClear();
});

async function setup() {
  const call = createLocalApi(
    () => host,
    () => now
  );
  const view = await call(inspect);
  if (!('target' in view)) throw Error('missing view');
  const query = { version: 1, op: 'layer.snapshot', target: view.target };
  const snapshot = await call(query);
  if (!('image' in snapshot)) throw Error('missing image');
  const clear = {
    version: 1,
    op: 'selection.clear',
    target: view.target,
    snapshotId: snapshot.snapshotId,
  };
  const asset = { ...clear, op: 'asset.read', assetId: snapshot.image.assetId };
  return { call, view, query, clear, asset, snapshot };
}
it('returns detached scoped PNG and mask assets with normalized layer metadata', async () => {
  const { view, call, asset, snapshot } = await setup();
  expect(snapshot).toMatchObject({
    pixelContract: {
      version: 1,
      format: 'rgba8-unorm',
      mask: 'r8-unorm',
      interpolation: 'premultiplied-srgb',
    },
    colorSpace: 'srgb',
    alphaMode: 'straight',
  });
  expect(view.layers[0]?.opacity).toBe(0.5);
  expect(read).toHaveBeenCalledWith('a', 'recovery');
  expect(snapshot.imageToDocument).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
  const bytes = await call(asset);
  if (!(bytes instanceof Uint8Array)) throw Error('missing bytes');
  bytes[0] = 9;
  expect(await call(asset)).toEqual(new Uint8Array([1, 2]));
  expect(await call({ ...asset, assetId: snapshot.mask?.assetId })).toEqual(
    new Uint8Array(16).fill(255)
  );
  await expect(call({ ...asset, assetId: 'other' })).rejects.toThrow('UNKNOWN_ASSET');
});
it('checks trust, declarations, grants and implemented capabilities independently', async () => {
  const { call, clear } = await setup();
  for (const [patch, reason] of [
    [{ trusted: false }, 'UNTRUSTED'],
    [{ declared: ['canvas:read'] }, 'DENIED'],
    [{ granted: ['canvas:read'] }, 'DENIED'],
    [{ capabilities: ['layer.snapshot'] }, 'UNSUPPORTED_CAPABILITY'],
  ] as const) {
    const original = host;
    host = { ...host, ...patch };
    await expect(call(clear)).rejects.toThrow(reason);
    host = original;
  }
});
it.each(['expiry', 'device', 'selection', 'plugin', 'document', 'stroke'])(
  'fences %s before read and write',
  async (kind) => {
    const { call, clear, asset } = await setup();
    if (kind === 'expiry') now += 30000;
    if (kind === 'device') invalidateDocumentDevice();
    if (kind === 'selection') useSelectionStore.getState().deselectAll();
    if (kind === 'plugin') host.generation++;
    if (kind === 'document') bumpDocumentSessionEpoch();
    if (kind === 'stroke') notePaintStrokeActive(true);
    const error =
      ({ device: 'DEVICE_LOST', plugin: 'REVOKED', stroke: 'BUSY' } as Record<string, string>)[
        kind
      ] ?? 'STALE_SNAPSHOT';
    await expect(call(clear)).rejects.toThrow(error);
    await expect(call(asset)).rejects.toThrow(error);
  }
);
it('fails closed when the snapshot changes during PNG readback', async () => {
  const { call, query } = await setup();
  const result = call(query);
  const concurrent = expect(call(query)).rejects.toThrow('BUSY');
  useSelectionStore.getState().deselectAll();
  await concurrent;
  await expect(result).rejects.toThrow('STALE_SNAPSHOT');
});
it('rechecks revocation at publication and rejects unknown fields and target changes', async () => {
  const { call, clear } = await setup();
  await expect(call({ ...clear, permission: true })).rejects.toThrow('INVALID_REQUEST');
  await expect(
    call({ ...clear, target: { ...clear.target, expectedRevision: 99 } })
  ).rejects.toThrow('STALE_SNAPSHOT');
  const detach = registerDocumentActions(async (action) => {
    if (action.type !== 'selection.clear') throw Error('wrong operation');
    host.generation++;
    return !!action.target?.authorized?.();
  });
  try {
    await expect(call(clear)).rejects.toThrow('REJECTED');
  } finally {
    detach();
  }
});

it('binds staged bytes to one asset, permits recovery after selection drift, and releases it', async () => {
  const patch = await import('./patch');
  const crop = patch.registerRegionReader(async () => new Uint8Array([5, 6]));
  try {
    host.capabilities = [...host.capabilities, 'image.stage', 'image.commit'];
    const { call, query } = await setup();
    const snapshot = await call({ ...query, scope: 'selection' });
    if (!('snapshotId' in snapshot)) throw Error('missing snapshot');
    const ref = { version: 1, target: query.target, snapshotId: snapshot.snapshotId };
    const rgba = new Uint8Array([255, 0, 0, 255]);
    const stage = { ...ref, op: 'image.stage', width: 1, height: 1, rgba };
    await expect(call({ ...stage, width: 2 })).rejects.toThrow('INVALID_DIMENSIONS');
    const first = await call(stage);
    const last = await call(stage);
    if (!('assetId' in first) || !('assetId' in last)) throw Error('missing asset');
    rgba.fill(0);
    const commit = {
      ...ref,
      op: 'image.commit',
      assetId: last.assetId,
      sizeMismatchPolicy: 'reject',
      featherPolicy: 'reuse_mask',
    };
    await expect(call({ ...commit, assetId: first.assetId })).rejects.toThrow('UNKNOWN_ASSET');
    for (const invalid of [0, -1, 0.105, 63, NaN, '0.63'])
      await expect(
        call({ ...commit, destination: 'new-layer', layerOpacity: invalid })
      ).rejects.toThrow('INVALID_OPACITY');
    await expect(call({ ...commit, layerOpacity: 0.63 })).rejects.toThrow('INVALID_REQUEST');
    await expect(call(commit)).rejects.toThrow('SIZE_MISMATCH');
    useSelectionStore.getState().deselectAll();
    await expect(call({ ...commit, sizeMismatchPolicy: 'cover' })).rejects.toThrow(
      'STALE_SNAPSHOT'
    );
    const readResult = {
      version: 1,
      op: 'image.result',
      snapshotId: ref.snapshotId,
      assetId: last.assetId,
    };
    expect(await call(readResult)).toEqual(new Uint8Array([255, 0, 0, 255]));
    await call({ ...ref, op: 'snapshot.release' });
    await expect(call(readResult)).rejects.toThrow('UNKNOWN_ASSET');
  } finally {
    crop();
  }
});

it('binds one write attempt to a completed snapshot and expires the idle tool', async () => {
  vi.useFakeTimers();
  const tools = trustedToolHost();
  try {
    const call = await tools.activate('builtin.local-png', 1);
    expect(() => tools.allowWrite()).toThrow('DENIED');
    const view = await call(inspect);
    if (!('target' in view)) throw Error('VIEW');
    await call({ op: 'layer.snapshot', version: 1, target: view.target });
    tools.allowWrite();
    await expect(call({ op: 'image.stage' })).rejects.toThrow();
    expect(() => tools.allowWrite()).toThrow('DENIED');
    await expect(call({ op: 'image.stage' })).rejects.toThrow('DENIED');
    await vi.advanceTimersByTimeAsync(31000);
    expect(tools.active()).toBe(false);
  } finally {
    tools.deactivate();
    vi.useRealTimers();
  }
});
it('loads only registered tools and revokes pending loads, old sessions and in-flight reads', async () => {
  const tools = trustedToolHost();
  const activate = () => tools.activate('builtin.local-png', 1);
  expect(() => tools.activate('unregistered', 1)).toThrow('UNSUPPORTED_TOOL');
  expect(() => tools.activate('builtin.local-png', 2)).toThrow('UNSUPPORTED_TOOL');
  const pending = activate();
  expect(activate()).toBe(pending);
  tools.deactivate();
  await expect(pending).rejects.toThrow('REVOKED');
  const old = await activate();
  const view = await old(inspect);
  if (!('target' in view)) throw Error('VIEW');
  const readback = old({ version: 1, op: 'layer.snapshot', target: view.target });
  tools.deactivate();
  await expect(readback).rejects.toThrow('REVOKED');
  expect(() => tools.allowWrite()).toThrow('REVOKED');
  const fresh = await activate();
  await expect(old(inspect)).rejects.toThrow('REVOKED');
  await expect(fresh(inspect)).resolves.toHaveProperty('target');
  tools.deactivate();
});

it('reads detached committed state during a stroke without new readback or an implicit finish', async () => {
  const { call, asset, view, query } = await setup();
  const original = view.layers[0]!.name;
  view.layers[0]!.name = 'tampered';
  notePaintStrokeActive(true);
  useDocumentStore.setState({
    layers: useDocumentStore.getState().layers.map((l) => ({ ...l, name: 'in flight' })),
  });
  const busy = await call(inspect);
  expect(busy).toMatchObject({ cached: true, writeState: 'stroke', layers: [{ name: original }] });
  expect(await call({ ...asset, op: 'asset.committed' })).toEqual(new Uint8Array([1, 2]));
  await expect(call(query)).rejects.toThrow('BUSY');
  expect(read).toHaveBeenCalledTimes(1);
  invalidateDocumentDevice();
  await expect(call(inspect)).rejects.toThrow('BUSY');
  call.dispose();
  await expect(call(inspect)).rejects.toThrow('REVOKED');
});
it('reports changed layer identities, rejects lagging cursors and resets across documents', async () => {
  const { call, view } = await setup();
  if (!('sequence' in view)) throw Error('missing cursor');
  const events = (after: number) => call({ op: 'document.events', version: 1, after });
  for (let i = 0; i < 66; i++) {
    useDocumentStore.setState({
      layers: useDocumentStore.getState().layers.map((l) => ({ ...l, name: String(i) })),
    });
    await call(inspect);
  }
  await expect(events(view.sequence)).rejects.toThrow('RESYNC_REQUIRED');
  expect(await events(view.sequence + 65)).toMatchObject({ events: [{ layerIds: ['a'] }] });
  bumpDocumentSessionEpoch();
  await expect(events(view.sequence)).rejects.toThrow('RESYNC_REQUIRED');
  call.dispose();
});
it.each(['timeout', 'exit', 'revoke'] as const)(
  'cancels a stalled composite job on %s',
  async (reason) => {
    const { registerRegionReader } = await import('./patch');
    const { useAppExitStore } = await import('@/stores/appExit');
    const detach = registerRegionReader(() => new Promise(() => {}));
    const tools = trustedToolHost();
    vi.useFakeTimers();
    try {
      const call = await tools.activate('builtin.local-png', 1, true);
      expect(() => tools.allowWrite()).toThrow('REVOKED');
      const view = await call(inspect);
      if (!('target' in view)) throw Error('no target');
      const input = { op: 'layer.snapshot', version: 1, target: view.target, scope: 'selection' };
      await expect(call(input)).rejects.toThrow('DENIED');
      const pending = call({ ...input, source: 'composite' });
      const outcome = expect(pending).rejects.toThrow(
        { exit: 'CLOSING', timeout: 'TIMEOUT', revoke: 'REVOKED' }[reason]
      );
      await expect(call(inspect)).rejects.toThrow('BUSY');
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(30001);
      else if (reason === 'exit') useAppExitStore.getState().setSaving();
      else tools.deactivate();
      await outcome;
      expect(tools.active()).toBe(false);
      await expect(call(inspect)).rejects.toThrow('REVOKED');
    } finally {
      tools.deactivate();
      detach();
      useAppExitStore.getState().reset();
      vi.useRealTimers();
    }
  }
);
it('invalidates indexed bounds on the next pixel generation without scanning the canvas', async () => {
  const { recordNewLayer, layerExtent } = await import('./contentBounds');
  const { markLayerContentChanged } = await import('@/stores/canvasContentActivity');
  markLayerContentChanged('a');
  const image = new ImageData(2, 2);
  image.data[7] = 255;
  recordNewLayer('a', { x: 1, y: 1, width: 2, height: 2 }, image);
  expect(layerExtent('a').contentBounds).toEqual({ x: 2, y: 1, width: 1, height: 1 });
  markLayerContentChanged('a');
  expect(layerExtent('a')).toMatchObject({ boundsKnown: false, contentBounds: null });
});
it('refreshes the observed revision after commit before the next stroke', async () => {
  const { prepareWrite, documentTarget } = await import('./transactions');
  const { call, view } = await setup();
  call.watch();
  try {
    const tx = prepareWrite(
      {
        ...documentTarget(),
        layerId: 'a',
        selectionGeneration: 0,
        expectedSelectionRevision: null,
      },
      () => true
    );
    expect(tx?.commit(() => true)).toBe(true);
    await Promise.resolve();
    notePaintStrokeActive(true);
    expect(await call(inspect)).toMatchObject({
      cached: true,
      revision: view.revision + 1,
      writeState: 'stroke',
    });
  } finally {
    call.dispose();
  }
});

it.each(['timeout', 'exit', 'revoke'])(
  'aborts pending local work on %s without touching the next grant',
  async (reason) => {
    const { useAppExitStore } = await import('@/stores/appExit');
    const report = vi.fn();
    const tools = trustedToolHost(report);
    const open = () => tools.activate('builtin.local-png', 1);
    const old = await open();
    vi.useFakeTimers();
    try {
      let signal!: AbortSignal, finish!: () => void;
      const job = tools.run((s) => {
        signal = s;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      const code = reason === 'timeout' ? 'TIMEOUT' : reason === 'exit' ? 'CLOSING' : 'REVOKED';
      const rejected = expect(job).rejects.toThrow(code);
      await expect(old(inspect)).rejects.toThrow('BUSY');
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(30000);
      else if (reason === 'exit') useAppExitStore.getState().setSaving();
      else tools.deactivate();
      await rejected;
      expect(report).toHaveBeenLastCalledWith(code, expect.any(Number));
      expect(signal.aborted).toBe(true);
      useAppExitStore.getState().reset();
      const next = await open();
      finish();
      await expect(old(inspect)).rejects.toThrow('REVOKED');
      await expect(next(inspect)).resolves.toHaveProperty('target');
    } finally {
      tools.deactivate();
      useAppExitStore.getState().reset();
      vi.useRealTimers();
    }
  }
);

it('preflights all batch targets, budgets and host grants before publishing', async () => {
  const { registerLayerBatch, applyLayerBatch } = await import('./layerProperties');
  const { useHistoryStore } = await import('@/stores/history');
  useHistoryStore.getState().clear();
  const { call, view } = await setup();
  const renderer = {
    updateLayer: vi.fn(),
  } as unknown as import('@/utils/layerRenderer').LayerRenderer;
  const detach = registerLayerBatch((plan, target) =>
    applyLayerBatch(plan, target, { renderer, refresh: vi.fn() })
  );
  const a = { type: 'layer.opacity', ids: ['a'], value: 0.42 };
  const b = { type: 'layer.blendMode', ids: ['a'], value: 'multiply' };
  const run = (...actions: unknown[]) =>
    call({ version: 1, op: 'document.batch', target: view.target, actions });
  try {
    await expect(run(a)).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    host.capabilities = [...host.capabilities, 'document.batch'];
    host.granted = ['canvas:read'];
    await expect(run(a)).rejects.toThrow('DENIED');
    host.granted = ['canvas:read', 'canvas:write'];
    await expect(run(a, { ...b, ids: ['missing'] })).rejects.toThrow('REJECTED');
    await expect(run(a, { ...b, type: 'layer.fill' })).rejects.toThrow('UNSUPPORTED_BATCH_ACTION');
    await expect(run({ ...a, ids: Array(1025).fill('a') })).rejects.toThrow('BATCH_LIMIT');
    await expect(run({ ...a, ids: Array(150).fill('a'.repeat(256)) })).rejects.toThrow(
      'BATCH_LIMIT'
    );
    expect(renderer.updateLayer).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    await expect(run(a, b)).resolves.toMatchObject({
      changed: 1,
      revision: view.target.expectedRevision + 1,
    });
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useDocumentStore.getState().layers[0]).toMatchObject({
      opacity: 42,
      blendMode: 'multiply',
    });
    await expect(run(a, b)).rejects.toThrow('STALE_SNAPSHOT');
  } finally {
    detach();
    call.dispose();
  }
});

it('publishes bounded tile deltas and refuses to infer missing regions or versions', async () => {
  const { useCanvasDirtyTileStore } = await import('@/stores/canvasDirtyTiles');
  const { markLayerContentChanged } = await import('@/stores/canvasContentActivity');
  const { call, view, asset, snapshot } = await setup();
  if (!('sequence' in view)) throw Error('missing cursor');
  notePaintStrokeActive(true);
  const region = { ...asset, op: 'region.committed', region: snapshot.exportRect };
  await expect(call(region)).resolves.toEqual(new Uint8Array([1, 2]));
  await expect(call({ ...region, region: { ...snapshot.exportRect, width: 1 } })).rejects.toThrow(
    'REGION_UNAVAILABLE'
  );
  expect(read).toHaveBeenCalledTimes(1);
  notePaintStrokeActive(false);
  const mark = () => useCanvasDirtyTileStore.getState().markLayerTiles('a', [{ x: 0, y: 0 }]);
  mark();
  mark();
  const events = (after: number) => call({ version: 1, op: 'document.events', after });
  const updates = await events(view.sequence);
  expect(updates).toMatchObject({
    events: [
      {
        schemaVersion: 1,
        docId: view.target.docId,
        changes: [{ layerId: 'a', pixels: { kind: 'tiles', size: 256, tiles: [{ x: 0, y: 0 }] } }],
      },
    ],
  });
  await expect(call(region)).rejects.toThrow('STALE_SNAPSHOT');
  if (!('sequence' in updates)) throw Error('missing cursor');
  markLayerContentChanged('a');
  mark();
  expect(await events(updates.sequence)).toMatchObject({
    events: [{ changes: [{ pixels: { kind: 'full' } }] }],
  });
  call.dispose();
});
