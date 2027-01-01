import { documentTarget, documentNeedsRecovery } from '/src/document/transactions.ts';
import { dispatchLayerBatch } from '/src/document/layerProperties.ts';
import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { getCanvasLayerPng } from '/src/stores/fileCanvasExport.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function pixels(id) {
  const bytes = (await getCanvasLayerPng(id, 'recovery')).bytes;
  const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
  const surface = document.createElement('canvas');
  surface.width = image.width;
  surface.height = image.height;
  const ctx = surface.getContext('2d');
  ctx.drawImage(image, 0, 0);
  image.close();
  return ctx.getImageData(0, 0, surface.width, surface.height).data;
}
export async function exerciseRebuild() {
  const origin = documentTarget(),
    id = doc.getState().activeLayerId,
    depth = () => history.getState().undoStack.length;
  const layer = () => doc.getState().layers.find((l) => l.id === id);
  const base = layer(),
    n = depth(),
    before = await pixels(id);
  const plan = [
    { type: 'layer.opacity', ids: [id], value: 47 },
    { type: 'layer.blendMode', ids: [id], value: 'multiply' },
  ];
  if (
    dispatchLayerBatch([...plan, { ...plan[0], ids: ['unknown'] }], origin) ||
    depth() !== n ||
    layer() !== base
  )
    throw Error('PARTIAL');
  const { createLocalApi } = await import('/src/document/localApi.ts');
  const api = createLocalApi(() => ({
    pluginId: 'builtin.fixture',
    trusted: true,
    generation: 1,
    declared: ['canvas:read', 'canvas:write'],
    granted: ['canvas:read', 'canvas:write'],
    capabilities: ['document.inspect', 'document.batch'],
  }));
  const { target } = await api({ version: 1, op: 'document.inspect' });
  const batch = {
    version: 1,
    op: 'document.batch',
    target,
    actions: [{ ...plan[0], value: 0.47 }, plan[1]],
  };
  const result = await api(batch);
  api.dispose();
  if (
    result.changed !== 1 ||
    depth() !== n + 1 ||
    documentTarget().expectedRevision !== origin.expectedRevision + 1 ||
    dispatchLayerBatch(plan, origin)
  )
    throw Error('BATCH');
  for (const name of ['undo', 'redo']) {
    document.querySelector('[data-testid=' + name + '-btn]').click();
    await wait(420);
    if (
      name === 'undo'
        ? layer().opacity !== base.opacity || layer().blendMode !== base.blendMode || depth() !== n
        : layer().opacity !== 47 || layer().blendMode !== 'multiply' || depth() !== n + 1
    )
      throw Error(name);
  }
  await waitForDesktopPersistIdle();
  const ctx = (await import('/src/gpu/context.ts')).GPUContext.getInstance();
  await ctx.initialize();
  const device = ctx.device;
  if (device) device.destroy();
  else window.dispatchEvent(new Event('sutu:gpu-device-lost'));
  for (let i = 0; i < 100 && !document.querySelector('[data-testid=recover-device]'); i++)
    await wait(50);
  if (!documentNeedsRecovery() || dispatchLayerBatch(plan, documentTarget()))
    throw Error('NOT_FROZEN');
  const { rescueCpuLayer } = await import('/src/document/cpuRescue.ts');
  const copy = await rescueCpuLayer(documentTarget(), id);
  const bitmap = await createImageBitmap(copy);
  if (bitmap.width !== 256 || bitmap.height !== 256 || !documentNeedsRecovery())
    throw Error('SALVAGE_FAILED');
  bitmap.close();
  const initialize = ctx.initialize;
  try {
    ctx.initialize = async () => {
      window.dispatchEvent(new Event('sutu:gpu-device-lost'));
      throw Error('SECOND_LOSS');
    };
    document.querySelector('[data-testid=recover-device]').click();
    for (let i = 0; i < 100 && !document.querySelector('[data-testid=rescue-layers]'); i++)
      await wait(50);
    if (
      document.querySelector('[data-testid=rescue-layers]')?.value !== id ||
      !documentNeedsRecovery() ||
      layer().opacity !== 47 ||
      depth() !== n + 1
    )
      throw Error('FAILED_RETRY_LOST_ORIGINAL');
  } finally {
    ctx.initialize = initialize;
  }
  document.querySelector('[data-testid=recover-device]').click();
  for (let i = 0; i < 200 && document.querySelector('[data-testid=recover-device]'); i++)
    await wait(60);
  if (
    documentNeedsRecovery() ||
    documentTarget().docId === origin.docId ||
    document.querySelector('[data-testid=recover-device]')
  )
    throw Error('NOT_RESTORED ' + document.querySelector('dialog[open]')?.textContent);
  if (layer()?.opacity !== 47 || layer()?.blendMode !== 'multiply')
    throw Error('JOURNAL ' + layer()?.opacity);
  const after = await pixels(id);
  if (!before.length || before.length !== after.length || before.some((v, i) => v !== after[i]))
    throw Error('PIXEL_DRIFT');
  if (device && device === ctx.device) throw Error('STALE_DEVICE');
  if (!dispatchLayerBatch([{ ...plan[0], value: 61 }], documentTarget()))
    throw Error('NOT_WRITABLE');
  return {
    retry: 'injected SECOND_LOSS, preserved CPU layer',
    batch: result,
    cpuBytes: copy.size,
    loss: device ? 'GPUDevice.destroy' : 'injected event',
    newDevice: !!ctx.device,
    rgba: after.length,
    opacity: layer().opacity,
    historyDelta: 1,
  };
}

// Only bundled into the isolated fixture. Fail after mutating the second real layer.
export async function exerciseBatchFault() {
  const { LayerRenderer } = await import('/src/utils/layerRenderer.ts');
  const prior = doc.getState(),
    origin = documentTarget(),
    stack = history.getState();
  const ids = prior.layers.map((l) => l.id);
  if (ids.length !== 2) throw Error('NEED_TWO_LAYERS');
  const calls = [];
  const update = LayerRenderer.prototype.updateLayer;
  let renderer;
  LayerRenderer.prototype.updateLayer = function (id, props) {
    renderer = this;
    update.call(this, id, props);
    calls.push(id);
    if (calls.length === 2) throw Error('SECOND_LAYER_FAULT');
  };
  try {
    dispatchLayerBatch(
      [
        { type: 'layer.opacity', value: 39, ids },
        { type: 'layer.blendMode', value: 'multiply', ids },
      ],
      origin
    );
    throw Error('FAULT_NOT_TRIGGERED');
  } catch (error) {
    if (error.message !== 'SECOND_LAYER_FAULT') throw error;
  } finally {
    LayerRenderer.prototype.updateLayer = update;
  }
  if (
    doc.getState().layers !== prior.layers ||
    doc.getState().isDirty !== prior.isDirty ||
    history.getState().undoStack !== stack.undoStack ||
    history.getState().redoStack !== stack.redoStack ||
    JSON.stringify(documentTarget()) !== JSON.stringify(origin) ||
    JSON.stringify(calls) !== JSON.stringify([...ids, ...ids.slice().reverse()]) ||
    prior.layers.some(
      (l) =>
        renderer.getLayer(l.id).opacity !== l.opacity ||
        renderer.getLayer(l.id).blendMode !== l.blendMode
    )
  )
    throw Error('PARTIAL_EDIT');
  return { calls, revision: origin.expectedRevision, depth: stack.undoStack.length };
}
