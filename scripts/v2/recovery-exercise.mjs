import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useFileStore as files } from '/src/stores/file.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { dispatchLayerAction } from '/src/document/actions.ts';
import {
  loadDesktopWorkspaceRecovery,
  loadDesktopWorkspaceCheckpoint,
} from '/src/stores/desktopWorkspacePersistence.ts';
import { waitForDesktopPersistIdle } from '/src/stores/desktopPersistenceQueue.ts';
import { documentTarget, invalidateDocumentDevice } from '/src/document/transactions.ts';
import { invoke } from '/src/platform/adapter/index.ts';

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
      throw Error('Expected an isolated empty session');
    doc.getState().initDocument({
      width: 256,
      height: 256,
      dpi: 72,
      background: { preset: 'white', fillColor: '#ffffff' },
      metadata: { documentKind: 'canvas' },
    });
    doc.getState().setDirty(true);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const id = doc.getState().activeLayerId;
    if (!id || !(await files.getState().runAutoSaveTick('idle', true)))
      throw Error('Missing checkpoint');
    const base = await loadDesktopWorkspaceRecovery();
    if (!base) throw Error('No base recovery');
    const read = async (name, opacity, mode, record) => {
      await waitForDesktopPersistIdle();
      const result = record ?? (await loadDesktopWorkspaceRecovery());
      const layer = result?.project.layers.find((l) => l.id === id);
      stages.push({
        name,
        checkpoint: result?.checkpointId,
        opacity: layer?.opacity,
        blendMode: layer?.blendMode,
      });
      if (
        result?.checkpointId !== base.checkpointId ||
        !layer ||
        Math.abs(layer.opacity - opacity) > 0.00001 ||
        layer.blendMode !== mode
      )
        throw Error('Wrong recovery ' + name);
    };
    await read('base', 1, 'normal', base);
    if (dispatchLayerAction({ type: 'layer.opacity', ids: [id], value: 55 }) !== 1)
      throw Error('Opacity rejected');
    await read('opacity', 0.55, 'normal');
    if (dispatchLayerAction({ type: 'layer.blendMode', ids: [id], value: 'multiply' }) !== 1)
      throw Error('Blend rejected');
    await read('blend', 0.55, 'multiply');
    await read('repeat', 0.55, 'multiply');
    const target = documentTarget();
    const request = {
      schema: 1,
      checkpointId: base.checkpointId,
      docId: target.docId,
      epoch: target.documentEpoch,
      expectedRevision: 0,
      revision: 1,
      properties: [{ layerId: id, opacity: 0.2, blendMode: 'normal' }],
    };
    let rejected = false;
    try {
      await invoke('append_layer_revision', { request });
    } catch (error) {
      rejected = String(error).includes('Stale journal');
    }
    if (!rejected) throw Error('Stale writer accepted');
    await read('immutable', 1, 'normal', await loadDesktopWorkspaceCheckpoint(base.checkpointId));
    for (const [button, mode] of [
      ['undo', 'normal'],
      ['redo', 'multiply'],
    ]) {
      document.querySelector('[data-testid=' + button + '-btn]').click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await read(button, 0.55, mode);
    }
    // Simulate epoch invalidation only. This does not destroy the physical device.
    invalidateDocumentDevice();
    if (documentTarget().deviceEpoch === target.deviceEpoch) throw Error('Device fence failed');
    await read('device-epoch-invalidated', 0.55, 'multiply');
    if (dispatchLayerAction({ type: 'layer.opacity', ids: [id], value: 37 }) !== 1)
      throw Error('New session edit rejected');
    await read('old-journal-fenced', 0.55, 'multiply');
    if (!(await files.getState().runAutoSaveTick('idle', true)))
      throw Error('Full checkpoint failed');
    const fresh = await loadDesktopWorkspaceRecovery();
    const layer = fresh?.project.layers.find((l) => l.id === id);
    if (
      !layer ||
      fresh.checkpointId === base.checkpointId ||
      Math.abs(layer.opacity - 0.37) > 0.00001 ||
      layer.blendMode !== 'multiply'
    )
      throw Error('Invalid fresh base');
    stages.push({
      name: 'new-base',
      checkpoint: fresh.checkpointId,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
    });
    return { ok: true, stages, rejected };
  } catch (error) {
    return { ok: false, error: String(error), stages };
  }
}
