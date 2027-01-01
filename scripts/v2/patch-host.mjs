import { exerciseProof, exerciseIcc, exerciseQuickExport } from './proof-ui.mjs';
import { exerciseBatchFault, exerciseRebuild } from './rebuild-ui.mjs';
import { exerciseSelection } from './selection-ui.mjs';
import { exerciseDrafts, checkInterruptedDraft } from './draft-ui.mjs';
import { exerciseSurface, exerciseResizeBands } from './surface-ui.mjs';
import { parkedDocument } from '/src/stores/parkedDocument.ts';
import { exerciseBands } from './band-ui.mjs';
import { waitForPersistIdle } from '/src/appExitSaveWait.ts';
import { exerciseStack, exerciseImport } from './stack-ui.mjs';
import { exerciseUi } from './patch-ui.mjs';
import { getCanvasLayerPng } from '/src/stores/fileCanvasExport.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
// Entry point injected only into the bundled phase0-probe fixture.
import { invoke, BaseDirectory, writeFile } from '/src/platform/adapter/index.ts';
import { canParkCanvas } from '/src/stores/fileCanvasExport.ts';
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
const standalone = import.meta.env.SUTU_RESTART_ONLY;
const report = (stage, data = {}) =>
  writeFile(
    'sutu-restart-' + stage + '.json',
    new TextEncoder().encode(JSON.stringify({ stage, ...data })),
    { baseDir: BaseDirectory.Temp }
  );
async function setup() {
  if (standalone) {
    await report('loaded');
    await invoke('v2_monotonic_us');
    await report('native');
    for (let i = 0; i < 300 && (!canParkCanvas() || useFileStore.getState().isLoading); i++)
      await wait(100);
    if (!canParkCanvas() || useFileStore.getState().isLoading) throw Error('CANVAS_TIMEOUT');
    await report('canvas');
  }
  const start = Date.now();
  for (
    let i = 0;
    Date.now() - start < 12000 && i < 120 && !document.querySelector('[data-testid=main-canvas]');
    i++
  )
    await wait(100);
  await wait(500);
  const recovery = await loadDesktopWorkspaceRecovery();
  if (recovery) {
    if (
      doc.getState().filePath ||
      doc.getState().width !== 256 ||
      doc.getState().height !== 256 ||
      !doc.getState().isDirty
    )
      throw Error(
        'RESTORE_FAILED_' + doc.getState().width + '_' + useFileStore.getState().loadingPhase
      );
    await waitForDesktopPersistIdle();
    return { id: documentTarget().docId, restored: true };
  }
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
  return { id, restored: false };
}
async function start() {
  const { id, restored } = await setup();
  const { write, selfTest, savePath } = standalone
    ? { write: true, selfTest: true }
    : await exchange({ ready: true, docId: id, restored });
  const principal = {
    pluginId: 'builtin.fixture',
    trusted: true,
    generation: 1,
    declared: ['canvas:read', 'canvas:write'],
    granted: write === true ? ['canvas:read', 'canvas:write'] : ['canvas:read'],
    capabilities: [
      'composite.snapshot',
      'document.inspect',
      'layer.snapshot',
      'image.stage',
      'image.commit',
    ],
  };
  const guard = () => {
    if (documentTarget().docId !== id || doc.getState().filePath) throw Error('STALE_FIXTURE');
    return principal;
  };
  const call = createLocalApi(guard);
  call.watch();
  let current;
  const inspect = () => call({ op: 'document.inspect', version: 1 });
  async function run({ name, args }) {
    guard();
    if (selfTest && write && name === 'draftRestart') return checkInterruptedDraft(args.saved);
    if (selfTest && write && name === 'exitFailure') {
      await waitForPersistIdle();
      const { useToastStore } = await import('/src/stores/toast.ts');
      const { useAppExitStore } = await import('/src/stores/appExit.ts');
      if (!useToastStore.getState().toasts.some((t) => t.variant === 'error' && t.durationMs === 0))
        throw Error('NO_EXHAUSTION_NOTICE');
      window.__requestAppExit();
      for (let i = 0; i < 200 && !document.querySelector('[data-testid=exit-cancel]'); i++)
        await wait(40);
      if (!document.querySelector('[data-testid=exit-save-as]')) throw Error('NO_SAVE_AS');
      const error = useAppExitStore.getState().errorMessage;
      document.querySelector('[data-testid=exit-cancel]').click();
      return {
        error,
        phase: useAppExitStore.getState().phase,
        dirty: doc.getState().isDirty,
        depth: history.getState().undoStack.length,
        checkpoint: (await loadDesktopWorkspaceRecovery())?.checkpointId,
      };
    }
    if (selfTest && write && name === 'fault') {
      const error = await new Promise((resolve) => {
        const stop = useFileStore.subscribe((state) => {
          if (state.error) {
            stop();
            resolve(state.error);
          }
        });
        document.querySelector('[data-testid=stack-add]').click();
      });
      const prior = await loadDesktopWorkspaceRecovery();
      return { error, checkpoint: prior?.checkpointId, depth: history.getState().undoStack.length };
    }
    if (selfTest && write && name === 'resumeCheckpoint') {
      const { requestRecoveryCheckpoint } = await import('/src/document/layerRecovery.ts');
      requestRecoveryCheckpoint();
      return true;
    }
    if (selfTest && write && name === 'drain') {
      await waitForPersistIdle();
      return true;
    }
    if (selfTest && write && restored && name === 'exportP3' && savePath?.endsWith('/fixture.ora'))
      return exerciseQuickExport(savePath.slice(0, -11) + 'fixture.png');
    if (selfTest && write && name === 'icc') return exerciseIcc();
    if (selfTest && write && name === 'proof') return exerciseProof();
    if (selfTest && write && name === 'batchFault') return exerciseBatchFault();
    if (selfTest && write && name === 'rebuild') return exerciseRebuild();
    if (selfTest && write && name === 'selection') return exerciseSelection();
    if (selfTest && write && name === 'resizeBands') return exerciseResizeBands();
    if (selfTest && write && name === 'surface') return exerciseSurface(args.kind);
    if (selfTest && write && name === 'bands') return exerciseBands();
    if (selfTest && write && name === 'imageStack') return exerciseImport(args.merge);
    if (selfTest && write && name === 'stack') return exerciseStack();
    if (selfTest && write && name === 'ui') return exerciseUi(args.newLayer, args.opacity);
    if (selfTest && write && name === 'overflow') {
      const checkpoints = [];
      for (let i = 0; i < 9; i++) {
        const bounds = { x: 40 + i, y: 73, width: 1, height: 1 };
        const compact = createCompactSelectionMask(256, 256, bounds, new Uint8Array([255]));
        selection.setState((s) => ({
          bounds,
          compactSelectionMask: compact,
          selectionMask: createLazySelectionImageData(compact),
          hasSelection: true,
          selectionMaskBuildId: s.selectionMaskBuildId + 1,
          revision: s.revision + 1,
        }));
        const { view } = await run({ name: 'snapshot', args: {} });
        await run({
          name: 'place',
          args: {
            snapshotId: view.snapshotId,
            width: 1,
            height: 1,
            policy: 'reject',
            rgba: encode(new Uint8Array([128 + i, 17, 18, 255])),
          },
        });
        const verified = await run({ name: 'verify', args: {} });
        checkpoints.push(verified.checkpoint);
      }
      return checkpoints;
    }
    if (selfTest && name === 'mirror') {
      const { notePaintStrokeActive, getPaintInputActivity } =
        await import('/src/stores/canvasContentActivity.ts');
      const { view, png } = await run({ name: 'composite', args: {} });
      const bitmap = await createImageBitmap(
        new Blob([Uint8Array.from(atob(png), (v) => v.charCodeAt(0))], { type: 'image/png' })
      );
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = [...ctx.getImageData(0, 0, 3, 1).data];
      notePaintStrokeActive(true);
      try {
        const busy = await inspect();
        const bytes = await call({
          ...current,
          op: 'region.committed',
          region: view.exportRect,
          assetId: view.image.assetId,
        });
        try {
          await call({
            ...current,
            op: 'region.committed',
            assetId: view.image.assetId,
            region: { ...view.exportRect, x: view.exportRect.x + 1 },
          });
          throw Error('ACCEPTED_UNCACHED_REGION');
        } catch (error) {
          if (error.message !== 'REGION_UNAVAILABLE') throw error;
        }
        if (
          !busy.cached ||
          busy.writeState !== 'stroke' ||
          encode(bytes) !== png ||
          !getPaintInputActivity().strokeActive
        )
          throw Error('BAD_MIRROR');
        return {
          pixels,
          layer: busy.layers.find((l) => l.id === busy.activeLayerId),
          state: busy.writeState,
        };
      } finally {
        notePaintStrokeActive(false);
      }
    }
    if (name === 'spec') return call({ version: 1, op: 'api.spec' });
    if (name === 'inspect') return inspect();
    if (name === 'events') return call({ version: 1, op: 'document.events', after: args.after });
    if (name === 'release') {
      if (!current || current.snapshotId !== args.snapshotId) throw Error('STALE_SNAPSHOT');
      const released = await call({ ...current, op: 'snapshot.release' });
      current = undefined;
      return released;
    }
    if (name === 'snapshot' || name === 'composite') {
      const { target } = await inspect();
      const view = await call({
        op: 'layer.snapshot',
        target,
        scope: 'selection',
        version: 1,
        ...(name === 'composite' ? { source: 'composite' } : {}),
      });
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
    if (selfTest && write && (name === 'verify' || name === 'roundtrip' || name === 'switch')) {
      if (args.direction) {
        document.querySelector('[data-testid=' + args.direction + '-btn]').click();
        await wait(450);
      }
      guard();
      await waitForDesktopPersistIdle();
      if (args.full && !(await useFileStore.getState().runAutoSaveTick('idle', true)))
        throw Error('CHECKPOINT_FAILED');
      const saved = await loadDesktopWorkspaceRecovery();
      const activeId = args.layerId ?? doc.getState().activeLayerId;
      const layer = saved?.project.layers.find((l) => l.id === activeId);
      const layerIds = doc.getState().layers.map((l) => l.id);
      if (JSON.stringify(layerIds) !== JSON.stringify(saved?.project.layers.map((l) => l.id)))
        throw Error('LAYER_ORDER_DRIFT');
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
      if (name === 'switch') {
        if (!restored || !savePath?.endsWith('/fixture.ora')) throw Error('NO_TEST_PATH');
        const second = savePath.replace(/fixture\.ora$/, 'second.ora');
        const files = useFileStore.getState();
        const read = async () =>
          decode((await getCanvasLayerPng(doc.getState().activeLayerId, 'recovery')).bytes);
        const save = async (path) => {
          doc.setState({ filePath: path, fileFormat: 'ora' });
          if (!(await files.save())) throw Error('SAVE_FAILED');
        };
        const a = await read();
        await save(savePath);
        if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#cc2233' })))
          throw Error('FILL_FAILED');
        await waitForPersistIdle();
        const b = await read();
        if (a[0] === b[0] || !history.getState().undoStack.length) throw Error('NO_EDIT');
        await save(second);
        const sessions = new Set([id]);
        for (const [path, expected] of [
          [savePath, a],
          [second, b],
        ]) {
          const opening = files.openPath(path, {
            trackRecent: false,
            rememberAsLastSaved: false,
            clearUnsavedTemp: false,
          });
          const staleSave = files.save();
          if (!(await opening) || (await staleSave)) throw Error('QUEUE_ISOLATION_FAILED');
          await waitForPersistIdle();
          await wait(400);
          sessions.add(documentTarget().docId);
          if (
            doc.getState().filePath !== path ||
            history.getState().undoStack.length ||
            history.getState().redoStack.length
          )
            throw Error('RESOURCE_LEAK');
          if ((await read()).some((v, i) => v !== expected[i]))
            throw Error('CROSS_DOCUMENT_PIXELS');
        }
        const prior = parkedDocument();
        if (!prior || prior.path !== savePath) throw Error('NO_PARKED_A_' + doc.getState().isDirty);
        document.querySelector('.app-menu .menu-btn').click();
        await wait(120);
        const button = document.querySelector('[data-testid=open-previous-copy]');
        if (!button || button.disabled) throw Error('NO_COPY_BUTTON');
        button.click();
        for (
          let n = 0;
          n < 80 && (doc.getState().filePath || useFileStore.getState().isLoading);
          n++
        )
          await wait(50);
        if (doc.getState().filePath) throw Error('CANNOT_RESUME_A');
        await waitForPersistIdle();
        if (doc.getState().filePath || (await read()).some((v, i) => v !== a[i]))
          throw Error('STALE_PARKED_PIXELS');
        await save(savePath);
        const bad = parkedDocument();
        if (!bad || bad.path !== second) throw Error('NO_PARKED_B');
        bad.project.layers[0].layerPngBytes = new Uint8Array([1, 2, 3]);
        if (await files.openPreviousCopy()) throw Error('CORRUPT_PNG_ACCEPTED');
        await wait(450);
        if (doc.getState().filePath !== savePath || (await read()).some((v, i) => v !== a[i]))
          throw Error('ROLLBACK_FAILED');
        return {
          drafts: await exerciseDrafts({ doc, files, second, read, a }),
          sessions: sessions.size,
          checked: a.length * 3 + b.length,
          colors: [a[0], b[0]],
          restored: true,
        };
      }
      if (name === 'roundtrip') {
        if (!restored || !savePath || !savePath.endsWith('/fixture.ora'))
          throw Error('NO_TEST_PATH');
        const original = await Promise.all(
          saved.project.layers.map((l) => decode(l.layerPngBytes))
        );
        doc.setState({
          metadata: { ...doc.getState().metadata, sourceIccHex: args.sourceIccHex },
          filePath: savePath,
          fileFormat: 'ora',
        });
        if (!(await useFileStore.getState().save()))
          throw Error('SAVE_ORA_' + useFileStore.getState().error);
        if (
          !(await useFileStore.getState().openPath(savePath, {
            asUntitled: true,
            trackRecent: false,
            rememberAsLastSaved: false,
            clearUnsavedTemp: false,
          }))
        )
          throw Error('OPEN_ORA_' + useFileStore.getState().error);
        await waitForDesktopPersistIdle();
        await wait(400);
        const layers = doc.getState().layers;
        if (doc.getState().metadata.sourceIccHex !== args.sourceIccHex)
          throw Error('ORA_SOURCE_ICC');
        if (layers.length !== original.length) throw Error('ORA_LAYER_COUNT');
        for (let i = 0; i < layers.length; i++) {
          const reopened = await decode((await getCanvasLayerPng(layers[i].id, 'recovery')).bytes);
          const mismatch = reopened.findIndex((value, j) => value !== original[i][j]);
          if (mismatch !== -1) throw Error('ORA_PIXEL_' + i + '_' + mismatch);
        }
        return { layers: layers.length, bytes: original.reduce((n, data) => n + data.length, 0) };
      }
      const active = await getCanvasLayerPng(layer.id, 'recovery');
      const live = await decode(active.bytes);
      const recovered = await decode(layer.layerPngBytes);
      if (args.overflow) {
        const expected = new Uint8Array(256 * 256 * 4);
        for (let i = 0; i < expected.length; i += 4) expected.set([20, 100, 200, 255], i);
        for (let i = 0; i < 9; i++) expected.set([128 + i, 17, 18, 255], (73 * 256 + 40 + i) * 4);
        if (expected.length !== live.length || recovered.length !== live.length)
          throw Error('RESTART_SIZE');
        const drift = expected.findIndex((value, i) => live[i] !== value);
        if (drift !== -1) throw Error('RESTART_PATTERN_' + drift);
      }
      const mismatch = live.findIndex((v, i) => v !== recovered[i]);
      if (mismatch !== -1) throw Error('PIXEL_DRIFT_' + mismatch);
      const stack = history.getState().undoStack;
      return {
        opacity: layer.opacity,
        liveOpacity: doc.getState().layers.find((l) => l.id === activeId)?.opacity,
        layerIds,
        activeId,
        depth: stack.length,
        checkpoint: saved.checkpointId,
        comparedBytes: live.length,
        pixels: (args.overflow
          ? Array.from({ length: 9 }, (_, i) => 40 + i)
          : [40, 41, 42, 43, 104, 105]
        ).map((x) => [...live.slice((73 * 256 + x) * 4, (73 * 256 + x + 1) * 4)]),
      };
    }
    throw Error('UNSUPPORTED');
  }
  if (standalone) {
    await report(restored ? 'restoring' : 'painting');
    if (!restored) {
      const base = await run({ name: 'verify', args: { full: true } });
      const checkpoints = await run({ name: 'overflow', args: {} });
      if (
        checkpoints.length !== 9 ||
        checkpoints.slice(0, 8).some((id) => id !== base.checkpoint) ||
        checkpoints[8] === base.checkpoint
      )
        throw Error('BUDGET_MISMATCH');
    }
    const result = await run({ name: 'verify', args: { overflow: true } });
    await report(restored ? 'reopened' : 'saved', result);
    return;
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
start().catch((error) =>
  standalone
    ? report('failed', { fatal: String(error).slice(0, 180) })
    : exchange({ fatal: String(error) })
);
