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

export async function captureLinkedCanvasBeforeExplicitSave(args: {
  hasLinkedSession: boolean;
  get: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['get'];
  set: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['set'];
}): Promise<boolean> {
  return !args.hasLinkedSession || (await captureLinkedCanvasSnapshotAction(args));
}

export async function prepareWorkspaceSave(args: {
  trigger: ArtboardPersistTrigger;
  hasLinkedSession: boolean;
  get: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['get'];
  set: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['set'];
}): Promise<boolean> {
  return args.trigger !== 'explicit' || (await captureLinkedCanvasBeforeExplicitSave(args));
}

export function createWorkspaceSaveAction(args: {
  clearAutosaveTimer: () => void;
  get: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['get'];
  set: Parameters<typeof captureLinkedCanvasSnapshotAction>[0]['set'];
  persist: (
    saveAs: boolean,
    writeMode: 'none' | 'dirty' | 'all',
    trigger: ArtboardPersistTrigger
  ) => Promise<boolean>;
}) {
  return async (
    saveAs = false,
    writeMode: 'none' | 'dirty' | 'all' = 'all',
    trigger: ArtboardPersistTrigger = 'internal'
  ): Promise<boolean> => {
    args.clearAutosaveTimer();
    if (
      !(await prepareWorkspaceSave({
        trigger,
        hasLinkedSession: args.get().linkedSession !== null,
        get: args.get,
        set: args.set,
      }))
    )
      return false;
    return await args.persist(saveAs, writeMode, trigger);
  };
}
