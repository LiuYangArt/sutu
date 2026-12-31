import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useSelectionStore as selection } from '/src/stores/selection.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { dispatchDocumentAction } from '/src/document/actions.ts';
import { createLocalApi } from '/src/document/localApi.ts';
import { loadDesktopWorkspaceRecovery } from '/src/stores/desktopWorkspacePersistence.ts';

async function sample(bytes) {
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.drawImage(image, 0, 0);
  image.close();
  return [...ctx.getImageData(4, 4, 1, 1).data];
}
export async function exercise(host) {
  const stages = [];
  try {
    if (
      !host.ok ||
      doc.getState().isDirty ||
      doc.getState().filePath ||
      history.getState().undoStack.length ||
      (await loadDesktopWorkspaceRecovery())
    )
      throw Error('Expected isolated session');
    doc
      .getState()
      .initDocument({
        width: 256,
        height: 256,
        dpi: 72,
        background: { preset: 'white', fillColor: '#ffffff' },
        metadata: { documentKind: 'canvas' },
      });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
    const principal = {
      pluginId: 'builtin.demo',
      trusted: true,
      generation: 1,
      declared: ['canvas:read', 'canvas:write'],
      granted: ['canvas:read'],
      capabilities: ['document.inspect', 'layer.snapshot', 'selection.clear'],
    };
    const call = createLocalApi(() => principal);
    const inspect = () => call({ version: 1, op: 'document.inspect' });
    if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#1464c8' })))
      throw Error('Fill rejected');
    await settle();
    selection.getState().selectAll(256, 256);
    await settle();
    const before = await inspect();
    stages.push({ before });
    const snapshot = await call({ op: 'layer.snapshot', version: 1, target: before.target });
    const args = { version: 1, target: before.target, snapshotId: snapshot.snapshotId };
    const read = (assetId) => call({ ...args, op: 'asset.read', assetId });
    const pixel = await sample(await read(snapshot.image.assetId));
    const mask = await read(snapshot.mask.assetId);
    stages.push({ snapshot, pixel, maskBytes: mask.length });
    if (pixel.join() !== '20,100,200,255' || mask.length !== 65536 || !mask.every((v) => v === 255))
      throw Error('Invalid PNG or R8');
    const clear = { ...args, op: 'selection.clear' };
    async function reject(request, code) {
      try {
        await call(request);
      } catch (error) {
        if (error.message === code) {
          stages.push({ rejected: code });
          return;
        }
        throw error;
      }
      throw Error('Accepted ' + code);
    }
    await reject(clear, 'DENIED');
    principal.granted.push('canvas:write');
    await reject({ ...clear, path: 'forbidden' }, 'INVALID_REQUEST');
    await reject({ ...clear, target: { ...before.target, layerId: 'other' } }, 'STALE_SNAPSHOT');
    const result = await call(clear);
    stages.push({ result });
    await settle();
    await reject(clear, 'STALE_SNAPSHOT');
    const after = await inspect();
    const fresh = await call({ version: 1, op: 'layer.snapshot', target: after.target });
    const cleared = await sample(
      await call({
        version: 1,
        op: 'asset.read',
        target: after.target,
        snapshotId: fresh.snapshotId,
        assetId: fresh.image.assetId,
      })
    );
    stages.push({ cleared, revision: after.revision });
    if (cleared[3] !== 0 || after.revision !== before.revision + 1) throw Error('Clear mismatch');
    document.querySelector('[data-testid=undo-btn]').click();
    await settle();
    const restored = await inspect();
    const undo = await call({ version: 1, op: 'layer.snapshot', target: restored.target });
    const pixelUndo = await sample(
      await call({
        version: 1,
        op: 'asset.read',
        target: restored.target,
        snapshotId: undo.snapshotId,
        assetId: undo.image.assetId,
      })
    );
    stages.push({ pixelUndo });
    if (pixelUndo.join() !== pixel.join()) throw Error('Undo mismatch');
    return { ok: true, stages };
  } catch (error) {
    return { ok: false, error: String(error), stages };
  }
}
