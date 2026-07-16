import { captureLinkedCanvasSnapshotAction } from '@/artboard/storeCanvasNavigation';
import { t } from '@/i18n';
import { save } from '@/platform/adapter';
import type { ArtboardPersistTrigger } from '@/artboard/persistQueue';

export async function promptForWorkspaceSavePath(
  defaultPath: string | null
): Promise<string | null> {
  return await save({
    title: t('artboard.dialog.filter.sutuWorkspace'),
    filters: [{ name: t('artboard.dialog.filter.sutuWorkspace'), extensions: ['sutu'] }],
    defaultPath: defaultPath ?? 'untitled-artboard.sutu',
  });
}

type CaptureSnapshotArgs = Parameters<typeof captureLinkedCanvasSnapshotAction>[0];
type WorkspaceWriteMode = 'none' | 'dirty' | 'all';
type WorkspaceSaveAction = (
  saveAs?: boolean,
  writeMode?: WorkspaceWriteMode,
  trigger?: ArtboardPersistTrigger
) => Promise<boolean>;

export function createWorkspaceSaveAction(args: {
  clearAutosaveTimer: () => void;
  get: CaptureSnapshotArgs['get'];
  set: CaptureSnapshotArgs['set'];
  persist: (
    saveAs: boolean,
    writeMode: WorkspaceWriteMode,
    trigger: ArtboardPersistTrigger
  ) => Promise<boolean>;
}): WorkspaceSaveAction {
  return async (saveAs = false, writeMode = 'all', trigger = 'internal'): Promise<boolean> => {
    args.clearAutosaveTimer();

    if (
      trigger === 'explicit' &&
      args.get().linkedSession !== null &&
      !(await captureLinkedCanvasSnapshotAction(args))
    ) {
      return false;
    }

    return await args.persist(saveAs, writeMode, trigger);
  };
}
