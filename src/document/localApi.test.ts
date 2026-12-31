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
