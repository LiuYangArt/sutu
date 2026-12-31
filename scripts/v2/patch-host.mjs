import { exerciseUi } from './patch-ui.mjs';
import { getCanvasLayerPng } from '/src/stores/fileCanvasExport.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
// Entry point injected only into the bundled phase0-probe fixture.
import { invoke } from '/src/platform/adapter/index.ts';
import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { useSelectionStore as selection } from '/src/stores/selection.ts';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
} from '/src/stores/compactSelectionMask.ts';
import { useFileStore } from '/src/stores/file.ts';
import { loadDesktopWorkspaceRecovery } from '/src/stores/desktopWorkspacePersistence.ts';
import { documentTarget } from '/src/document/transactions.ts';
import { createLocalApi } from '/src/document/localApi.ts';
import { dispatchDocumentAction } from '/src/document/actions.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exchange = async (value) =>
  JSON.parse(await invoke('fixture_exchange', { response: JSON.stringify(value) }));
function encode(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192)
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}
async function setup() {
  for (let i = 0; i < 120 && !document.querySelector('[data-testid=main-canvas]'); i++)
    await wait(100);
  await wait(500);
  if (
    !document.querySelector('[data-testid=main-canvas]') ||
    doc.getState().isDirty ||
    doc.getState().filePath ||
    history.getState().undoStack.length ||
    (await loadDesktopWorkspaceRecovery())
  )
    throw Error('NOT_ISOLATED');
  doc.getState().initDocument({
    width: 256,
    height: 256,
    dpi: 72,
    background: { preset: 'transparent' },
    metadata: { documentKind: 'canvas' },
  });
  const id = documentTarget().docId;
  await wait(400);
  if (
    id !== documentTarget().docId ||
    !(await dispatchDocumentAction({ type: 'layer.fill', color: '#1464c8' }))
  )
    throw Error('FILL_FAILED');
  await wait(350);
  if (id !== documentTarget().docId) throw Error('STALE_FIXTURE');
  const bounds = { x: 41, y: 73, width: 64, height: 32 };
  const alpha = new Uint8Array(bounds.width * bounds.height).fill(255);
  alpha[0] = 0;
  alpha[1] = 128;
  const compact = createCompactSelectionMask(256, 256, bounds, alpha);
  selection.setState((s) => ({
    bounds,
    compactSelectionMask: compact,
    selectionMask: createLazySelectionImageData(compact),
    hasSelection: true,
    selectionMaskBuildId: s.selectionMaskBuildId + 1,
    revision: s.revision + 1,
  }));
  await wait(350);
  return id;
}
async function start() {
  const id = await setup();
  const { write, selfTest } = await exchange({ ready: true, docId: id });
  const principal = {
    pluginId: 'builtin.fixture',
    trusted: true,
    generation: 1,
    declared: ['canvas:read', 'canvas:write'],
    granted: write === true ? ['canvas:read', 'canvas:write'] : ['canvas:read'],
    capabilities: ['document.inspect', 'layer.snapshot', 'image.stage', 'image.commit'],
  };
  const guard = () => {
    if (documentTarget().docId !== id || doc.getState().filePath) throw Error('STALE_FIXTURE');
    return principal;
  };
  const call = createLocalApi(guard);
  let current;
  const inspect = () => call({ op: 'document.inspect', version: 1 });
  async function run({ name, args }) {
    guard();
    if (selfTest && write && name === 'ui') return exerciseUi();
    if (name === 'inspect') return inspect();
    if (name === 'snapshot') {
      const { target } = await inspect();
      const view = await call({ op: 'layer.snapshot', target, scope: 'selection', version: 1 });
      current = { target, snapshotId: view.snapshotId, version: 1 };
      const read = async (assetId) => encode(await call({ ...current, op: 'asset.read', assetId }));
      return { view, png: await read(view.image.assetId), mask: await read(view.mask.assetId) };
    }
    if (name === 'place') {
      if (!current || current.snapshotId !== args.snapshotId) throw Error('STALE_SNAPSHOT');
      const binding = current;
      const { assetId } = await call({
        ...binding,
        op: 'image.stage',
        width: args.width,
        height: args.height,
        rgba: Uint8Array.from(atob(args.rgba), (v) => v.charCodeAt(0)),
      });
      const result = await call({
        ...binding,
        op: 'image.commit',
        assetId,
        sizeMismatchPolicy: args.policy,
        featherPolicy: 'reuse_mask',
      });
      current = undefined;
      await wait(350);
      return { ...result, assetId };
    }
    if (selfTest && write && name === 'verify') {
      if (args.direction) {
        document.querySelector('[data-testid=' + args.direction + '-btn]').click();
        await wait(450);
      }
      guard();
      await waitForDesktopPersistIdle();
      if (args.full && !(await useFileStore.getState().runAutoSaveTick('idle', true)))
        throw Error('CHECKPOINT_FAILED');
      const saved = await loadDesktopWorkspaceRecovery();
      const layer = saved?.project.layers.find((l) => l.id === doc.getState().activeLayerId);
      if (!layer?.layerPngBytes?.length) throw Error('NO_PIXELS');
      async function decode(bytes) {
        const bitmap = await createImageBitmap(
          new Blob([new Uint8Array(bytes)], { type: 'image/png' })
        );
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        if (canvas.width !== 256 || canvas.height !== 256) throw Error('INVALID_LAYER_SIZE');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return ctx.getImageData(0, 0, 256, 256).data;
      }
      const active = await getCanvasLayerPng(layer.id, 'recovery');
      const live = await decode(active.bytes);
      const recovered = await decode(layer.layerPngBytes);
      const mismatch = live.findIndex((v, i) => v !== recovered[i]);
      if (mismatch !== -1) throw Error('PIXEL_DRIFT_' + mismatch);
      const stack = history.getState().undoStack;
      return {
        depth: stack.length,
        checkpoint: saved.checkpointId,
        comparedBytes: live.length,
        pixels: [40, 41, 42, 43, 104, 105].map((x) => [
          ...live.slice((73 * 256 + x) * 4, (73 * 256 + x + 1) * 4),
        ]),
      };
    }
    throw Error('UNSUPPORTED');
  }
  let reply = { ok: true };
  for (;;) {
    const req = await exchange(reply);
    try {
      reply = { ok: true, result: await run(req) };
    } catch (e) {
      reply = { ok: false, error: String(e.message) };
    }
  }
}
start().catch((error) => exchange({ fatal: String(error) }));
