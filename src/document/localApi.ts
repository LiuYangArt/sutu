import { readRegion, placeImage, type ResultImage } from './patch';
import { authorize, type Authority } from '../../packages/contracts/access';
import { checkPlacement, patchToSource } from '../../packages/contracts/snapshot';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { hasFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { getPaintInputActivity } from '@/stores/canvasContentActivity';
import { getCanvasLayerPng } from '@/stores/fileCanvasExport';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { documentTarget, documentWriteActive } from './transactions';
import { layerPreviewActive } from './layerRecovery';
import { dispatchDocumentAction } from './actions';

function inspectState(ownWrite = false) {
  const doc = useDocumentStore.getState(),
    selection = useSelectionStore.getState();
  if (!doc.activeLayerId || !doc.width || !doc.height) throw Error('NO_DOCUMENT');
  if (doc.metadata.documentKind !== 'canvas') throw Error('UNSUPPORTED_DOC_KIND');
  if (
    (!ownWrite && documentWriteActive()) ||
    getPaintInputActivity().strokeActive ||
    useTransformToolbarStore.getState().isActive ||
    isAppExitBlockingInput() ||
    hasFloatingSelectionSession() ||
    layerPreviewActive() ||
    selection.selectionMaskPending ||
    selection.moveOffset
  )
    throw Error('BUSY');
  const t = documentTarget();
  const target = {
    workspaceId: t.workspaceId,
    docId: t.docId,
    documentEpoch: t.documentEpoch,
    expectedRevision: t.expectedRevision,
    layerId: doc.activeLayerId,
    deviceEpoch: t.deviceEpoch,
    contentVersion: t.contentVersion,
    selectionRevision: selection.revision,
    selectionGeneration: selection.selectionMaskBuildId,
    width: doc.width,
    height: doc.height,
  };
  const view = {
    schemaVersion: 1,
    workspaceId: t.workspaceId,
    docId: t.docId,
    documentEpoch: t.documentEpoch,
    docKind: doc.metadata.documentKind,
    activeLayerId: doc.activeLayerId,
    writeState: 'idle',
    selectionState: selection.hasSelection ? 'ready' : 'none',
    target,
    revision: t.expectedRevision,
    deviceEpoch: t.deviceEpoch,
    contentVersion: t.contentVersion,
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    layers: doc.layers.map(
      ({ id, name, type, visible, locked, opacity, blendMode, parent, isBackground }) => ({
        id,
        name,
        kind: isBackground ? 'background' : type,
        visible,
        locked,
        opacity: opacity / 100,
        blendMode,
        parentId: parent ?? null,
        contentBounds: null,
      })
    ),
    selectionRevision: selection.revision,
    selectionGeneration: selection.selectionMaskBuildId,
    selectionBounds: selection.bounds ? { ...selection.bounds } : null,
  };
  return { doc, selection, t, target, view };
}
type State = ReturnType<typeof inspectState>;
function unchanged(a: State, b: State) {
  return (
    a.doc.layers === b.doc.layers &&
    a.selection.selectionMask === b.selection.selectionMask &&
    JSON.stringify(a.view) === JSON.stringify(b.view)
  );
}
function exact(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).length !== keys.length ||
    !keys.every((k) => Object.prototype.hasOwnProperty.call(input, k))
  )
    throw Error('INVALID_REQUEST');
}
function requireTarget(input: unknown, expected: State['target']) {
  const keys = Object.keys(expected) as (keyof typeof expected)[];
  exact(input, keys);
  if (keys.some((k) => input[k] !== expected[k])) throw Error('STALE_SNAPSHOT');
}
function maskFor({ selection: s, doc }: State) {
  if (!s.hasSelection) return;
  const b = s.bounds,
    c = s.compactSelectionMask;
  if (
    !b ||
    !c ||
    !c.bounds ||
    c.docWidth !== doc.width ||
    c.docHeight !== doc.height ||
    ![b.x, b.y, b.width, b.height].every(Number.isSafeInteger) ||
    b.width <= 0 ||
    b.height <= 0 ||
    b.x < 0 ||
    b.y < 0 ||
    b.x + b.width > doc.width ||
    b.y + b.height > doc.height ||
    c.bounds.x !== b.x ||
    c.bounds.y !== b.y ||
    c.bounds.width !== b.width ||
    c.bounds.height !== b.height
  )
    throw Error('UNSUPPORTED_MASK');
  if (c.isFullCanvasSolid) return new Uint8Array(b.width * b.height).fill(255);
  if (c.alpha.length !== b.width * b.height) throw Error('INVALID_MASK');
  return c.alpha.slice();
}

// One active lease per adapter. RPC callers supply data only, never grant or validation callbacks.
export function createLocalApi(authority: () => Authority, now = () => performance.now()) {
  const principal = authority();
  const { pluginId, generation } = principal;
  function check(op: Parameters<typeof authorize>[1]) {
    const host = authority();
    if (host.pluginId !== pluginId || host.generation !== generation) throw Error('REVOKED');
    authorize(host, op);
  }
  let current: Awaited<ReturnType<typeof capture>> | undefined;

  let capturing = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let staged: { snapshotId: string; assetId: string; image: ResultImage } | undefined;
  async function capture(state: State, local: boolean) {
    const { doc, selection, target, t } = state;
    if (!doc.layers.some((l) => l.id === target.layerId && l.type === 'raster'))
      throw Error('UNSUPPORTED_LAYER');
    if (
      local &&
      state.view.selectionBounds &&
      state.view.selectionBounds.width * state.view.selectionBounds.height > 4194304
    )
      throw Error('LIMIT');
    if (!local && doc.width * doc.height > 16777216) throw Error('LIMIT');
    const mask = maskFor(state);
    if (local && (!mask || !state.view.selectionBounds)) throw Error('NO_SELECTION');
    const region = local
      ? state.view.selectionBounds!
      : { x: 0, y: 0, width: doc.width, height: doc.height };
    const png = local
      ? { bytes: await readRegion(target.layerId, region) }
      : await getCanvasLayerPng(target.layerId, 'recovery');
    check('layer.snapshot');
    if (!unchanged(state, inspectState())) throw Error('STALE_SNAPSHOT');
    if (!png?.bytes.length || png.bytes.length + (mask?.length ?? 0) > 64 * 1024 * 1024)
      throw Error('ASSET_UNAVAILABLE');
    const bytes = png.bytes.slice();
    const lease = {
      ...target,
      baseRevision: t.expectedRevision,
      selectionRevision: selection.revision,
      deviceEpoch: t.deviceEpoch,
      pluginId,
      generation,
      snapshotId: crypto.randomUUID(),
      expiresAt: now() + 30000,
    };
    const assetId = crypto.randomUUID(),
      maskId = mask ? crypto.randomUUID() : null;
    const imageToDocument = patchToSource(
      { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      { a: 1, b: 0, c: 0, d: 1, tx: region.x, ty: region.y }
    );
    const imageSize = { width: region.width, height: region.height };
    const metadata = {
      ...state.view,
      op: 'layer.snapshot' as const,
      ...lease,
      targetLayerId: target.layerId,
      image: { assetId, ...imageSize, mimeType: 'image/png', expiresAt: lease.expiresAt },
      imageSize,
      exportRect: region,
      imageToDocument,
      pixelContract: {
        version: 1,
        format: 'rgba8-unorm',
        mask: 'r8-unorm',
        interpolation: 'premultiplied-srgb',
      },
      colorSpace: 'srgb',
      alphaMode: 'straight',
      format: 'image/png',
      mask:
        maskId && state.view.selectionBounds
          ? {
              assetId: maskId,
              mimeType: 'image/raw-r8',
              expiresAt: lease.expiresAt,
              ...state.view.selectionBounds,
            }
          : undefined,
    };
    return { state, lease, metadata, local, image: bytes, mask, maskId, assetId };
  }
  return async function request(input: unknown) {
    const op = (input as { op?: unknown } | null)?.op;
    // A stale target cannot accept a write, but the caller can retrieve its own
    // result for a manual retry until release, supersession or lease expiry.
    if (op === 'image.result') {
      exact(input, ['version', 'op', 'snapshotId', 'assetId']);
      check('image.stage');
      if (
        input.version !== 1 ||
        !current ||
        !staged ||
        staged.snapshotId !== input.snapshotId ||
        staged.assetId !== input.assetId ||
        !(now() < current.lease.expiresAt)
      )
        throw Error('UNKNOWN_ASSET');
      return staged.image.rgba.slice();
    }
    if (op === 'document.inspect') {
      exact(input, ['version', 'op']);
      if (input.version !== 1) throw Error('INVALID_REQUEST');
      check(op);
      return { ...inspectState().view, op: 'document.inspect' as const };
    }
    if (op === 'layer.snapshot') {
      const local = (input as { scope?: unknown }).scope === 'selection';
      exact(input, ['version', 'op', 'target', ...(local ? ['scope'] : [])]);
      if (input.version !== 1) throw Error('INVALID_REQUEST');
      check(op);
      const state = inspectState();
      requireTarget(input.target, state.target);
      if (capturing) throw Error('BUSY');
      capturing = true;
      const result = await capture(state, local).finally(() => {
        capturing = false;
      });
      check('layer.snapshot');
      if (!unchanged(state, inspectState())) throw Error('STALE_SNAPSHOT');
      staged = undefined;
      current = result;
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        staged = undefined;
        current = undefined;
      }, 30000);
      return structuredClone(result.metadata);
    }
    if (
      op !== 'asset.read' &&
      op !== 'selection.clear' &&
      op !== 'image.stage' &&
      op !== 'image.commit' &&
      op !== 'snapshot.release'
    )
      throw Error('INVALID_REQUEST');
    exact(input, [
      'version',
      'op',
      'target',
      'snapshotId',
      ...(op === 'asset.read' ? ['assetId'] : []),
      ...(op === 'image.stage' ? ['width', 'height', 'rgba'] : []),
      ...(op === 'image.commit'
        ? [
            'assetId',
            'sizeMismatchPolicy',
            'featherPolicy',
            ...((input as { destination?: unknown }).destination === 'new-layer'
              ? ['destination']
              : []),
          ]
        : []),
    ]);
    if (input.version !== 1 || typeof input.snapshotId !== 'string') throw Error('INVALID_REQUEST');
    const snapshotId = input.snapshotId;
    if (op === 'snapshot.release') {
      check('layer.snapshot');
      if (!current || current.lease.snapshotId !== snapshotId) throw Error('STALE_SNAPSHOT');
      requireTarget(input.target, current.state.target);
      current = undefined;
      staged = undefined;
      clearTimeout(expiry);
      return { released: true };
    }
    const validate = (ownWrite = false) => {
      check(op === 'asset.read' ? 'layer.snapshot' : op);
      const active = inspectState(ownWrite);
      const record = current;
      if (!record) throw Error('STALE_SNAPSHOT');
      requireTarget(input.target, record.state.target);
      if (
        active.t.docId !== record.lease.docId ||
        active.t.documentEpoch !== record.lease.documentEpoch
      )
        throw Error('STALE_SNAPSHOT');
      const status = checkPlacement(
        record.lease,
        { snapshotId, target: record.state.target },
        {
          ...active.target,
          selectionRevision: active.selection.revision,
          revision: active.t.expectedRevision,
          writeState: 'idle',
          docKind: active.doc.metadata.documentKind,
          pluginId,
          generation,
          deviceEpoch: active.t.deviceEpoch,
          deviceLost: false,
        },
        now()
      );
      if (status !== 'OK') throw Error(status);
      if (!unchanged(record.state, active)) throw Error('STALE_SNAPSHOT');
      return record;
    };
    const record = validate();
    if (op === 'asset.read') {
      if (input.assetId === record.assetId) return record.image.slice();
      if (record.mask && input.assetId === record.maskId) return record.mask.slice();
      throw Error('UNKNOWN_ASSET');
    }
    const { selection, t, target } = record.state;
    if (!selection.hasSelection || !record.mask) throw Error('NO_SELECTION');
    const boundAsset = staged;
    const bound = {
      ...t,
      layerId: target.layerId,
      selectionGeneration: selection.selectionMaskBuildId,
      expectedSelectionRevision: selection.selectionMaskRevision,
      authorized: () => {
        try {
          return validate(true) === record && (op !== 'image.commit' || staged === boundAsset);
        } catch {
          return false;
        }
      },
    };
    if (op === 'image.stage') {
      const { width, height, rgba } = input;
      if (
        !record.local ||
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width * height > 4194304 ||
        !(rgba instanceof Uint8Array) ||
        rgba.length !== width * height * 4
      )
        throw Error('INVALID_DIMENSIONS');
      const assetId = crypto.randomUUID();
      staged = { assetId, snapshotId, image: { width, height, rgba: new Uint8Array(rgba) } };
      return { version: 1, snapshotId, assetId, width, height, expiresAt: record.lease.expiresAt };
    }
    let ok: boolean;
    if (op === 'image.commit') {
      const policy = input.sizeMismatchPolicy;
      if (
        !record.local ||
        !staged ||
        staged.snapshotId !== snapshotId ||
        input.assetId !== staged.assetId
      )
        throw Error('UNKNOWN_ASSET');
      if (
        input.featherPolicy !== 'reuse_mask' ||
        (policy !== 'fit' && policy !== 'cover' && policy !== 'reject')
      )
        throw Error('INVALID_REQUEST');
      const region = record.metadata.exportRect;
      if (
        policy === 'reject' &&
        (region.width !== staged.image.width || region.height !== staged.image.height)
      )
        throw Error('SIZE_MISMATCH');
      ok = await placeImage({
        target: bound,
        newLayer: input.destination === 'new-layer',
        image: staged.image,
        region,
        mask: record.mask,
        policy,
      });
    } else ok = await dispatchDocumentAction({ type: 'selection.clear', target: bound });
    if (!ok) throw Error('REJECTED');
    if (current === record) {
      current = undefined;
      staged = undefined;
      clearTimeout(expiry);
    }
    return { ok, revision: t.expectedRevision + 1 };
  };
}
