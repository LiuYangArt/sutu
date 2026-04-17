import { useEffect } from 'react';
import { ConfirmUnsavedChangesDialog } from '@/components/ConfirmUnsavedChangesDialog';
import { useI18n } from '@/i18n';
import { useArtboardStore } from '@/stores/artboard';

export function ArtboardDeleteDialog(): JSX.Element {
  const { t } = useI18n();
  const board = useArtboardStore((s) => s.currentBoard);
  const pendingDeleteItemId = useArtboardStore((s) => s.pendingDeleteItemId);
  const cancelDeleteSelected = useArtboardStore((s) => s.cancelDeleteSelected);
  const deleteSelected = useArtboardStore((s) => s.deleteSelected);
  const pendingDeleteItemName =
    board?.items.find((item) => item.id === pendingDeleteItemId)?.name ?? null;

  useEffect(() => {
    if (pendingDeleteItemId && pendingDeleteItemName === null) {
      cancelDeleteSelected();
    }
  }, [cancelDeleteSelected, pendingDeleteItemId, pendingDeleteItemName]);

  return (
    <ConfirmUnsavedChangesDialog
      isOpen={pendingDeleteItemName !== null}
      title={t('artboard.deleteConfirm.title')}
      message={t('artboard.deleteConfirm.message', {
        name: pendingDeleteItemName ?? '',
      })}
      cancelLabel={t('common.cancel')}
      closeLabel={t('common.close')}
      onCancel={cancelDeleteSelected}
      actions={[
        {
          label: t('artboard.deleteConfirm.delete'),
          onClick: deleteSelected,
          tone: 'danger',
        },
      ]}
    />
  );
}
