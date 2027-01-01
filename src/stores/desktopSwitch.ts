import type { FileState } from './file';
import type { createProjectLoader } from './projectActivation';
import type { OpenPathOptions } from './fileStoreUtils';
import { useToastStore } from './toast';
import { t } from '@/i18n';
import { useSettingsStore } from './settings';
import { storeDraft } from './switchDrafts';
import { capturePrevious, parkPrevious, parkedDocument, type Parked } from './parkedDocument';
import { useDocumentStore } from './document';
import { enqueueDesktopPersistTask } from './desktopPersistenceQueue';
import { documentTarget } from '@/document/transactions';
import { getRuntimeAdapterKind, invoke, exists } from '@/platform/adapter';
import type { ProjectDataV2 } from '@/platform/formats/types';
export function createDesktopSwitch(
  reserveOpen: () => () => boolean,
  loadProjectDataIntoDocument: ReturnType<typeof createProjectLoader>
) {
  return async function loadProjectIntoDocument(
    filePath: string,
    options: OpenPathOptions,
    set: (partial: Partial<FileState>) => void,
    copy?: Parked
  ): Promise<boolean> {
    const runtime = getRuntimeAdapterKind();
    if (runtime !== 'tauri') {
      const message = '[file] openPath is unavailable in web runtime';
      set({ error: message });
      return false;
    }

    const owns = reserveOpen();
    return await enqueueDesktopPersistTask('load', async ({ markLoadFailure }) => {
      if (!owns()) return false;
      set({ isLoading: true, loadingPhase: 'opening', error: null });

      try {
        set({ loadingPhase: 'decoding' });
        const ipcStart = performance.now();
        const projectData =
          copy?.project ?? (await invoke<ProjectDataV2>('load_project_v2', { path: filePath }));
        const ipcTransferMs = performance.now() - ipcStart;
        if (!owns()) {
          set({ isLoading: false, loadingPhase: null });
          return false;
        }

        if (projectData.benchmark?.sessionId) {
          invoke('report_benchmark', {
            sessionId: projectData.benchmark.sessionId,
            phase: 'ipc_transfer',
            durationMs: ipcTransferMs,
          });
        }
        const previous = await capturePrevious(owns);
        if (!owns() || (copy && !copy.dirty && parkedDocument() !== copy)) {
          set({ isLoading: false, loadingPhase: null });
          return false;
        }
        if (useDocumentStore.getState().isDirty) {
          if (!previous?.dirty) throw Error(t('toolbar.menu.draftFailed'));
          try {
            await storeDraft(documentTarget().docId, previous);
          } catch {
            throw Error(t('toolbar.menu.draftFailed'));
          }
          if (!owns()) {
            set({ isLoading: false, loadingPhase: null });
            return false;
          }
          useToastStore.getState().pushToast(t('toolbar.menu.draftSaved'), { variant: 'info' });
        }
        const opened = await loadProjectDataIntoDocument(
          filePath,
          projectData,
          options,
          'tauri',
          set,
          previous
        );
        if (opened) parkPrevious(previous);
        return opened;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        useToastStore.getState().pushToast(errorMessage, { variant: 'error' });
        markLoadFailure(errorMessage);
        set({ isLoading: false, loadingPhase: null, error: errorMessage });
        if (!options.suppressErrorLog) {
          console.error('Open failed:', error);
        }

        if (options.trackRecent) {
          try {
            const stillExists = await exists(filePath);
            if (!stillExists) {
              useSettingsStore.getState().removeRecentFile(filePath);
            }
          } catch {
            // Keep recent entry when file existence cannot be verified.
          }
        }

        return false;
      }
    });
  };
}
