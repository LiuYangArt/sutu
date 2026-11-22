import { t } from '@/i18n';
import { save } from '@/platform/adapter';

export async function promptForWorkspaceSavePath(
  defaultPath: string | null
): Promise<string | null> {
  return await save({
    title: t('artboard.dialog.filter.sutuWorkspace'),
    filters: [{ name: t('artboard.dialog.filter.sutuWorkspace'), extensions: ['sutu'] }],
    defaultPath: defaultPath ?? 'untitled-artboard.sutu',
  });
}
