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
  if (
    dispatchLayerBatch(plan, origin) !== 1 ||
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
    cpuBytes: copy.size,
    loss: device ? 'GPUDevice.destroy' : 'injected event',
    newDevice: !!ctx.device,
    rgba: after.length,
    opacity: layer().opacity,
    historyDelta: 1,
  };
}
