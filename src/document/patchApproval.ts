import { pngColorInfo } from '../../packages/engine/pngColor';
import { trustedToolHost } from './trustedTools';
import { stagePlacement } from './patch';
import { documentTarget, committedSnapshotCurrent } from './transactions';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';

const PIXELS = 1024 * 1024;
const audit: {
  generation: number;
  jobId: string;
  time: number;
  docId: string;
  layerId: string;
  revision: number;
  event: string;
}[] = [];
export function approvalEvents() {
  return audit.map((row) => ({ ...row }));
}

async function decodePng(file: Blob, signal: AbortSignal) {
  if (!file.size || file.size > 8 * 1024 * 1024) throw Error('LIMIT');
  const header = new Uint8Array(await file.slice(0, 24).arrayBuffer());
  if (
    header.length !== 24 ||
    ![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((v, i) => header[i] === v)
  )
    throw Error('INVALID_PNG');
  signal.throwIfAborted();
  const view = new DataView(header.buffer);
  const width = view.getUint32(16),
    height = view.getUint32(20);
  if (!width || !height || width * height > PIXELS || Math.max(width, height) > 8192)
    throw Error('LIMIT');
  const bitmap = await createImageBitmap(file);
  try {
    signal.throwIfAborted();
    if (bitmap.width !== width || bitmap.height !== height) throw Error('INVALID_PNG');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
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
  const jobId = crypto.randomUUID();
  let generation = 0;
  const host = trustedToolHost((event, n) => {
    generation = n;
    log(event);
  });
  let phase: 'new' | 'reading' | 'preview' | 'writing' | 'closed' = 'new';

  const log = (event: string) => {
    audit.push({
      jobId,
      generation,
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
    if (phase === 'new' && reason === 'revoke') log('deny');
    phase = 'closed';

    host.deactivate(reason === 'committed' ? 'completed' : 'REVOKED');
    log(reason);
  }
  const valid = () => {
    const current = useDocumentStore.getState(),
      s = useSelectionStore.getState();
    return (
      phase !== 'closed' &&
      (phase === 'new' || host.active()) &&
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
  async function composite() {
    if (phase !== 'new' || !valid()) throw Error('STALE_SNAPSHOT');
    const region = selection.bounds;
    if (!selection.hasSelection || !region || region.width * region.height > PIXELS)
      throw Error('LIMIT');
    phase = 'reading';
    const call = await host.activate('builtin.local-png', 1, true);
    const view = await call({ op: 'document.inspect', version: 1 });
    if (!('target' in view) || !valid()) throw Error('STALE_SNAPSHOT');
    const snap = await call({
      version: 1,
      op: 'layer.snapshot',
      scope: 'selection',
      source: 'composite',
      target: view.target,
    });
    if (!('image' in snap)) throw Error('UNKNOWN_ASSET');
    const bytes = await call({
      op: 'asset.read',
      version: 1,
      target: view.target,
      snapshotId: snap.snapshotId,
      assetId: snap.image.assetId,
    });
    if (!(bytes instanceof Uint8Array)) throw Error('UNKNOWN_ASSET');
    const result = await host.run((signal) =>
      decodePng(new Blob([bytes.slice()], { type: 'image/png' }), signal)
    );
    if (!valid() || performance.now() >= snap.expiresAt) throw Error('STALE_SNAPSHOT');
    log('composite-ready');
    phase = 'preview';
    return { result, expiresAt: snap.expiresAt };
  }
  async function preview(
    file: File,
    policy: 'fit' | 'cover',
    newLayer = false,
    layerOpacity = 100
  ) {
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
    const call = await host.activate('builtin.local-png', 1);
    log('read');
    const { result, color } = await host.run(async (signal) => {
      if (file.size > 8 * 1024 * 1024) throw Error('LIMIT');
      const color = pngColorInfo(new Uint8Array(await file.arrayBuffer()));
      signal.throwIfAborted();
      const result = await decodePng(file, signal);
      return { result, color };
    });
    if (color.requiresNotice) log('browser-srgb8');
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

    const read = (assetId: string) => call({ ...binding, op: 'asset.read', assetId });
    const bytes = await read(snap.image.assetId),
      mask = await read(snap.mask.assetId);
    if (!(bytes instanceof Uint8Array) || !(mask instanceof Uint8Array))
      throw Error('UNKNOWN_ASSET');
    const before = await host.run((signal) =>
      decodePng(new Blob([bytes.slice()], { type: 'image/png' }), signal)
    );
    const image = {
      width: result.width,
      height: result.height,
      rgba: new Uint8Array(result.data.buffer),
    };
    const after = stagePlacement(newLayer ? new ImageData(region.width, region.height) : before, {
      image,
      mask,
      region,
      policy,
    });
    if (!after) throw Error('NO_CHANGE');
    if (!valid() || !host.active() || performance.now() >= snap.expiresAt)
      throw Error('STALE_SNAPSHOT');
    phase = 'preview';
    log('preview');
    async function apply() {
      if (phase !== 'preview' || !valid()) throw Error('STALE_SNAPSHOT');
      phase = 'writing';
      host.allowWrite();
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
          ...(newLayer ? { destination: 'new-layer', layerOpacity: layerOpacity / 100 } : {}),
        });

        revoke('committed');
      } finally {
        revoke('rejected');
      }
    }
    return { before, after, apply, color, expiresAt: snap.expiresAt };
  }
  return {
    job: () => ({ jobId, generation, phase, docId: origin.docId, layerId }),
    composite,
    preview,
    revoke,
    valid,
    layer: layer?.name,
    region: selection.bounds,
    revision: origin.expectedRevision,
  };
}
