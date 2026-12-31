import { useToastStore } from './toast';
import { t } from '@/i18n';
import type { WebCanvasDraftRepositoryErrorCode } from './webCanvasDraftPersistence';
import {
  getWebDraftRestoreIssueMessageKey,
  getWebDraftSaveIssueMessageKey,
} from './fileStoreUtils';
const WEB_DRAFT_TOAST_COOLDOWN_MS = 60000;
let lastWebDraftToast: { code: string; at: number } | null = null;
export function resetDraftNotifications() {
  lastWebDraftToast = null;
}
function shouldShowWebDraftToast(code: string): boolean {
  const now = Date.now();
  if (
    lastWebDraftToast &&
    lastWebDraftToast.code === code &&
    now - lastWebDraftToast.at < WEB_DRAFT_TOAST_COOLDOWN_MS
  ) {
    return false;
  }
  lastWebDraftToast = { code, at: now };
  return true;
}

export function notifyWebDraftSaveIssue(code: WebCanvasDraftRepositoryErrorCode): void {
  if (!shouldShowWebDraftToast(`save:${code}`)) {
    return;
  }

  useToastStore.getState().pushToast(t(getWebDraftSaveIssueMessageKey(code)), {
    variant: 'error',
  });
}

export function notifyWebDraftRestoreFailure(code: WebCanvasDraftRepositoryErrorCode): void {
  if (!shouldShowWebDraftToast(`restore:${code}`)) {
    return;
  }

  useToastStore.getState().pushToast(t(getWebDraftRestoreIssueMessageKey(code)), {
    variant: 'error',
  });
}

export function notifyWebDraftRestored(sourceName: string | null): void {
  if (!shouldShowWebDraftToast(`restored:${sourceName ?? 'untitled'}`)) {
    return;
  }

  const message = sourceName
    ? t('fileStore.webDraft.toast.restoredNamed', { name: sourceName })
    : t('fileStore.webDraft.toast.restoredUntitled');
  useToastStore.getState().pushToast(message, { variant: 'info' });
}
