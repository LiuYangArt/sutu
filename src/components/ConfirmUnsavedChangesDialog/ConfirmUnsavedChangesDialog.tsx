import { useState } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n';
import './ConfirmUnsavedChangesDialog.css';

interface ConfirmDialogAction {
  label: string;
  onClick: () => unknown | Promise<unknown>;
  tone?: 'default' | 'danger' | 'primary';
}

interface ConfirmUnsavedChangesDialogProps {
  isOpen: boolean;
  title?: string;
  message?: string;
  cancelLabel?: string;
  closeLabel?: string;
  actions?: ConfirmDialogAction[];
  onSave?: () => Promise<void>;
  onDontSave?: () => void;
  onCancel: () => void;
}

function createDefaultActions(args: {
  t: (key: string) => string;
  onDontSave?: () => void;
  onSave?: () => Promise<void>;
}): ConfirmDialogAction[] {
  const nextActions: ConfirmDialogAction[] = [];
  if (args.onDontSave) {
    nextActions.push({
      label: args.t('confirmUnsaved.dontSave'),
      onClick: args.onDontSave,
      tone: 'danger',
    });
  }
  if (args.onSave) {
    nextActions.push({
      label: args.t('common.save'),
      onClick: args.onSave,
      tone: 'primary',
    });
  }
  return nextActions;
}

export function ConfirmUnsavedChangesDialog({
  isOpen,
  title,
  message,
  cancelLabel,
  closeLabel,
  actions,
  onSave,
  onDontSave,
  onCancel,
}: ConfirmUnsavedChangesDialogProps): JSX.Element | null {
  const { t } = useI18n();
  const [pendingActionIndex, setPendingActionIndex] = useState<number | null>(null);

  if (!isOpen) return null;

  const resolvedActions = actions ?? createDefaultActions({ t, onDontSave, onSave });
  const isActionPending = pendingActionIndex !== null;

  async function handleAction(action: ConfirmDialogAction, index: number): Promise<void> {
    if (isActionPending) return;
    setPendingActionIndex(index);
    try {
      await action.onClick();
    } finally {
      setPendingActionIndex(null);
    }
  }

  return (
    <div className="confirm-unsaved-overlay" role="presentation">
      <div
        className="confirm-unsaved-panel mica-panel"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mica-panel-header confirm-unsaved-header">
          <h2>{title ?? t('confirmUnsaved.title')}</h2>
          <button
            className="confirm-unsaved-close-btn"
            onClick={onCancel}
            title={closeLabel ?? t('common.close')}
            disabled={isActionPending}
          >
            <X size={18} />
          </button>
        </div>

        <div className="confirm-unsaved-body">
          <div className="confirm-unsaved-text">{message ?? t('confirmUnsaved.message')}</div>

          <div className="confirm-unsaved-actions">
            <button
              className="confirm-unsaved-btn"
              onClick={onCancel}
              type="button"
              disabled={isActionPending}
            >
              {cancelLabel ?? t('common.cancel')}
            </button>
            {resolvedActions.map((action, index) => {
              const toneClass = action.tone && action.tone !== 'default' ? ` ${action.tone}` : '';
              return (
                <button
                  key={`${action.label}-${index}`}
                  className={`confirm-unsaved-btn${toneClass}`}
                  onClick={() => void handleAction(action, index)}
                  type="button"
                  disabled={isActionPending}
                >
                  {action.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
