import { createLocalApi } from './localApi';
import { stagePlacement } from './patch';
import { documentTarget, committedSnapshotCurrent } from './transactions';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import type { Authority } from '../../packages/contracts/access';

const PIXELS = 1024 * 1024;
const audit: { time: number; docId: string; layerId: string; revision: number; event: string }[] =
  [];
export function approvalEvents() {
  return audit.map((row) => ({ ...row }));
}

async function decodePng(file: Blob) {
  if (!file.size || file.size > 8 * 1024 * 1024) throw Error('LIMIT');
  const header = new Uint8Array(await file.slice(0, 24).arrayBuffer());
  if (
    header.length !== 24 ||
    ![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((v, i) => header[i] === v)
  )
    throw Error('INVALID_PNG');
  const view = new DataView(header.buffer);
  const width = view.getUint32(16),
    height = view.getUint32(20);
  if (!width || !height || width * height > PIXELS || Math.max(width, height) > 8192)
    throw Error('LIMIT');
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw Error('INVALID_PNG');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('NO_CONTEXT');
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, width, height);
  } finally {
    bitmap.close();
  }
}

// A fresh instance per dialog. Nothing is granted before the read click.
export function createApproval() {
  const doc = useDocumentStore.getState(),
    selection = useSelectionStore.getState(),
    origin = documentTarget();
  const layer = doc.layers.find((l) => l.id === doc.activeLayerId);
  const layerId = layer?.id ?? '';
  const authority: Authority = {
    pluginId: 'builtin.local-png',
    generation: 1,
    trusted: true,
    declared: ['canvas:read', 'canvas:write'],
    granted: [],
    capabilities: ['document.inspect', 'layer.snapshot', 'image.stage', 'image.commit'],
  };
  const call = createLocalApi(() => authority);
  let phase: 'new' | 'reading' | 'preview' | 'writing' | 'closed' = 'new';
  let release: (() => Promise<unknown>) | undefined;
  const log = (event: string) => {
    audit.push({
      time: Date.now(),
      docId: origin.docId,
      revision: origin.expectedRevision,
      layerId,
      event,
    });
    if (audit.length > 128) audit.shift();
  };
  function revoke(reason = 'revoke') {
    if (phase === 'closed') return;
    phase = 'closed';
    const done = release?.();
    release = undefined;
    authority.generation++;
    authority.granted = [];
    log(reason);
    void done?.catch((error) => console.warn('[Placement] Release after invalidation', error));
  }
  const valid = () => {
    const current = useDocumentStore.getState(),
      s = useSelectionStore.getState();
    return (
      committedSnapshotCurrent(origin) &&
      current.activeLayerId === layerId &&
      current.layers === doc.layers &&
      current.width === doc.width &&
      current.height === doc.height &&
      s.revision === selection.revision &&
      s.selectionMaskBuildId === selection.selectionMaskBuildId &&
      s.selectionMask === selection.selectionMask
    );
  };
  async function preview(file: File, policy: 'fit' | 'cover') {
    if (phase !== 'new' || !valid()) throw Error('STALE_SNAPSHOT');
    const region = selection.bounds;
    if (
      !region ||
      !selection.hasSelection ||
      selection.selectionMaskPending ||
      !layer ||
      layer.locked ||
      layer.isBackground ||
      layer.type !== 'raster'
    )
      throw Error('INVALID_TARGET');
    if (region.width * region.height > PIXELS || Math.max(region.width, region.height) > 8192)
      throw Error('LIMIT');
    phase = 'reading';
    authority.granted = ['canvas:read'];
    log('read');
    const result = await decodePng(file);
    if (!valid()) throw Error('STALE_SNAPSHOT');
    const view = await call({ op: 'document.inspect', version: 1 });
    if (!('target' in view) || !valid()) throw Error('STALE_SNAPSHOT');
    const snap = await call({
      op: 'layer.snapshot',
      scope: 'selection',
      version: 1,
      target: view.target,
    });
    if (!('image' in snap) || !snap.mask) throw Error('NO_SELECTION');
    const binding = { version: 1, snapshotId: snap.snapshotId, target: view.target };
    release = () => call({ ...binding, op: 'snapshot.release' });
    const read = (assetId: string) => call({ ...binding, op: 'asset.read', assetId });
    const bytes = await read(snap.image.assetId),
      mask = await read(snap.mask.assetId);
    if (!(bytes instanceof Uint8Array) || !(mask instanceof Uint8Array))
      throw Error('UNKNOWN_ASSET');
    const before = await decodePng(new Blob([bytes.slice()], { type: 'image/png' }));
    const image = {
      width: result.width,
      height: result.height,
      rgba: new Uint8Array(result.data.buffer),
    };
    const after = stagePlacement(before, { image, mask, region, policy });
    if (!after) throw Error('NO_CHANGE');
    if (!valid() || authority.generation !== 1 || performance.now() >= snap.expiresAt)
      throw Error('STALE_SNAPSHOT');
    phase = 'preview';
    log('preview');
    async function apply() {
      if (phase !== 'preview' || !valid()) throw Error('STALE_SNAPSHOT');
      phase = 'writing';
      authority.granted = ['canvas:read', 'canvas:write'];
      log('allow-once');
      try {
        const staged = await call({ ...binding, op: 'image.stage', ...image });
        if (!('assetId' in staged)) throw Error('UNKNOWN_ASSET');
        await call({
          ...binding,
          op: 'image.commit',
          assetId: staged.assetId,
          sizeMismatchPolicy: policy,
          featherPolicy: 'reuse_mask',
        });
        release = undefined;
        revoke('committed');
      } finally {
        revoke('rejected');
      }
    }
    return { before, after, apply, expiresAt: snap.expiresAt };
  }
  return {
    preview,
    revoke,
    valid,
    layer: layer?.name,
    region: selection.bounds,
    revision: origin.expectedRevision,
  };
}
