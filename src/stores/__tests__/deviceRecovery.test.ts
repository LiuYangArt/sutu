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
