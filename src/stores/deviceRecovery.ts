import {
  deviceInvalidations,
  requireDocumentRecovery,
  documentTarget,
  sameDocument,
  documentNeedsRecovery,
} from '@/document/transactions';
import { recoveryCheckpointFor, requestRecoveryCheckpoint } from '@/document/layerRecovery';
import { prepareClearUndo } from '@/document/clearHistoryRecovery';
import type { WorkspaceRecoveryPayload } from '@/platform/workspace/types';
import { enqueueDesktopPersistTask, waitForDesktopPersistIdle } from './desktopPersistenceQueue';
import { loadDesktopWorkspaceRecovery } from './desktopWorkspacePersistence';
import { useToastStore } from './toast';

export async function prepareRecoveryHistory(payload: WorkspaceRecoveryPayload) {
  if (payload.journalDegraded) {
    useToastStore
      .getState()
      .pushToast('恢复日志校验失败，已回退到完整检查点。请核对最近编辑和撤销记录。', {
        variant: 'error',
        durationMs: 0,
      });
    return;
  }
  return prepareClearUndo(payload);
}
export function createDeviceRecovery(
  load: (
    payload: WorkspaceRecoveryPayload,
    undo: Awaited<ReturnType<typeof prepareClearUndo>>
  ) => Promise<boolean>
) {
  // A failed hydration may have retired the old document. Keep only an
  // identity-bound retry ticket; never rebase the journal on partial content.
  let retry: { docId: string; id: string } | undefined;
  const checkpoint = (docId: string) =>
    retry?.docId === docId ? retry.id : recoveryCheckpointFor(docId);
  // Never fall through to recent files or to another document's latest checkpoint.
  return async function rebuildFromCheckpoint(
    origin: ReturnType<typeof documentTarget>,
    remount: () => void
  ) {
    const serial = deviceInvalidations();
    const id = checkpoint(origin.docId);
    if (!id || !sameDocument(origin) || !documentNeedsRecovery())
      throw Error('NO_BOUND_CHECKPOINT');
    let attempt: ReturnType<typeof documentTarget> | undefined;
    try {
      const restored = await enqueueDesktopPersistTask('load', async () => {
        const payload = await loadDesktopWorkspaceRecovery();
        if (!payload || payload.checkpointId !== id) throw Error('CHECKPOINT_CHANGED');
        const undo = await prepareRecoveryHistory(payload);
        if (!sameDocument(origin) || checkpoint(origin.docId) !== id)
          throw Error('DOCUMENT_CHANGED');
        remount();
        if (!sameDocument(origin)) throw Error('DOCUMENT_CHANGED');
        // The project loader resets the session synchronously before its first await.
        const loading = load(payload, undo);
        attempt = documentTarget();
        if (!(await loading)) throw Error('RESTORE_FAILED');
        if (serial !== deviceInvalidations() || !sameDocument(attempt) || documentNeedsRecovery())
          throw Error('RESTORE_INTERRUPTED');
        return {
          target: documentTarget(),
          revision: payload.journalRevision ?? 0,
          created: payload.createdAtMs,
        };
      });
      await waitForDesktopPersistIdle();
      if (!sameDocument(restored.target) || documentNeedsRecovery())
        throw Error('HYDRATION_FAILED');
      // The journal may already contain deltas. Only the next full checkpoint may rebase it.
      retry = undefined;
      requestRecoveryCheckpoint();
      return { id, revision: restored.revision, created: restored.created };
    } catch (error) {
      const live = documentTarget();
      if (attempt && live.docId === attempt.docId) {
        requireDocumentRecovery(live);
        retry = { docId: live.docId, id };
      }
      throw error;
    }
  };
}
