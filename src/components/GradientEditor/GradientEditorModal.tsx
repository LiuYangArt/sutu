import { useCallback, useRef } from 'react';
import { X } from 'lucide-react';
import { usePanelStore } from '@/stores/panel';
import { GradientEditor } from './index';
import { useI18n } from '@/i18n';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { useModalDialog } from '@/hooks/useModalDialog';

export function GradientEditorModal(): JSX.Element | null {
  const { t } = useI18n();
  const isOpen = usePanelStore((s) => s.panels['gradient-panel']?.isOpen ?? false);
  const closePanel = usePanelStore((s) => s.closePanel);
  const contentScroll = useStableScrollbarDrag<HTMLDivElement>();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const handleClose = useCallback(() => closePanel('gradient-panel'), [closePanel]);

  const { backdropProps, dialogProps } = useModalDialog({
    isOpen,
    onClose: handleClose,
    dialogRef,
  });

  if (!isOpen) return null;

  return (
    <div className="gradient-editor-overlay" role="presentation" {...backdropProps}>
      <div
        ref={dialogRef}
        className="gradient-editor-modal mica-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gradient-editor-dialog-title"
        {...dialogProps}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gradient-editor-modal-header mica-panel-header">
          <h2 id="gradient-editor-dialog-title">{t('app.panel.gradientEditor')}</h2>
          <button
            type="button"
            className="gradient-editor-close-btn"
            onClick={handleClose}
            title={t('gradientEditor.close')}
            aria-label={t('gradientEditor.close')}
          >
            <X size={18} />
          </button>
        </div>
        <div
          className="gradient-editor-modal-content"
          ref={contentScroll.containerRef}
          {...contentScroll.events}
        >
          <GradientEditor />
        </div>
      </div>
    </div>
  );
}
