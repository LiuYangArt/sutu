import { it, expect, vi, afterEach } from 'vitest';
import { bumpDocumentSessionEpoch } from '../desktopWorkspaceState';
import { createDeviceRecovery, prepareRecoveryHistory } from '../deviceRecovery';
import { useToastStore } from '../toast';
import { bindLayerCheckpoint } from '@/document/layerRecovery';
import {
  documentTarget,
  requireDocumentRecovery,
  documentNeedsRecovery,
} from '@/document/transactions';
import type { WorkspaceRecoveryPayload } from '@/platform/workspace/types';
const read = vi.hoisted(() => vi.fn());
vi.mock('../desktopWorkspacePersistence', () => ({ loadDesktopWorkspaceRecovery: read }));
afterEach(() => {
  bindLayerCheckpoint(null);
  bumpDocumentSessionEpoch();
  vi.clearAllMocks();
});
it('never remounts for missing, unrelated or late recovery heads', async () => {
  const mount = vi.fn(),
    load = vi.fn(),
    restore = createDeviceRecovery(load);
  const owner = documentTarget();
  requireDocumentRecovery(owner);
  await expect(restore(owner, mount)).rejects.toThrow('NO_BOUND_CHECKPOINT');
  bindLayerCheckpoint('bound');
  read.mockResolvedValueOnce({ checkpointId: 'other' });
  await expect(restore(owner, mount)).rejects.toThrow('CHECKPOINT_CHANGED');
  expect(documentNeedsRecovery()).toBe(true);
  read.mockImplementationOnce(async () => {
    bumpDocumentSessionEpoch();
    return { checkpointId: 'bound', project: { width: 512, height: 512 } };
  });
  await expect(restore(owner, mount)).rejects.toThrow('DOCUMENT_CHANGED');
  expect(documentNeedsRecovery()).toBe(false);
  expect(load).not.toHaveBeenCalled();
  expect(mount).not.toHaveBeenCalled();
});
it('reports a damaged journal and never resurrects its undo image', async () => {
  const toast = vi.spyOn(useToastStore.getState(), 'pushToast').mockReturnValue('warning');
  try {
    expect(
      await prepareRecoveryHistory({ journalDegraded: true } as WorkspaceRecoveryPayload)
    ).toBeUndefined();
    expect(toast).toHaveBeenCalledWith(
      expect.stringContaining('检查点'),
      expect.objectContaining({ variant: 'error' })
    );
  } finally {
    toast.mockRestore();
  }
});

it('salvages a frozen CPU layer without a checkpoint and rejects late copies', async () => {
  const { registerRescueSurface, rescueCpuLayer } = await import('@/document/cpuRescue');
  const { useDocumentStore } = await import('../document');
  const prior = useDocumentStore.getState();
  const layer = { canvas: document.createElement('canvas') };
  const blob = new Blob(['fixture'], { type: 'image/png' });
  let finish: BlobCallback = () => {};
  layer.canvas.toBlob = (cb) => {
    finish = cb;
  };
  const detach = registerRescueSurface({
    current: { getLayer: () => layer } as unknown as import('@/utils/layerRenderer').LayerRenderer,
  });
  try {
    useDocumentStore.setState({
      layers: [
        {
          name: 'test',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          id: 'cpu',
          type: 'raster',
        },
      ],
    });
    bindLayerCheckpoint(null);
    const owner = documentTarget();
    await expect(rescueCpuLayer(owner, 'cpu')).rejects.toThrow('NO_CPU_LAYER');
    requireDocumentRecovery(owner);
    const copy = rescueCpuLayer(owner, 'cpu');
    finish(blob);
    expect(await copy).toBe(blob);
    expect(documentNeedsRecovery()).toBe(true);
    const stale = rescueCpuLayer(owner, 'cpu');
    bumpDocumentSessionEpoch();
    finish(blob);
    await expect(stale).rejects.toThrow('CPU_COPY_UNAVAILABLE');
  } finally {
    detach();
    useDocumentStore.setState(prior);
  }
});

it('freezes failed hydration, retries only the original head and rejects another loss', async () => {
  const { invalidateDocumentDevice } = await import('@/document/transactions');
  const payload = { checkpointId: 'A', project: { width: 512, height: 512 } };
  const mount = vi.fn();
  let count = 0;
  const restore = createDeviceRecovery(async () => {
    bumpDocumentSessionEpoch();
    if (++count === 1) throw Error('decode failed');
    invalidateDocumentDevice();
    return true;
  });
  requireDocumentRecovery(documentTarget());
  bindLayerCheckpoint('A');
  read.mockResolvedValueOnce(payload);
  await expect(restore(documentTarget(), mount)).rejects.toThrow('decode failed');
  expect(documentNeedsRecovery()).toBe(true);
  read.mockResolvedValueOnce({ ...payload, checkpointId: 'B' });
  await expect(restore(documentTarget(), mount)).rejects.toThrow('CHECKPOINT_CHANGED');
  expect(mount).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce(payload);
  await expect(restore(documentTarget(), mount)).rejects.toThrow('RESTORE_INTERRUPTED');
  expect(documentNeedsRecovery()).toBe(true);
  expect(mount).toHaveBeenCalledTimes(2);
});
