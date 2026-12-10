import { X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useToastStore, type Toast } from '@/stores/toast';
import './ToastLayer.css';

export function ToastLayer() {
  const { t } = useI18n();
  const toasts = useToastStore((s) => s.toasts);
  const removeToast = useToastStore((s) => s.removeToast);
  const pauseToast = useToastStore((s) => s.pauseToast);
  const resumeToast = useToastStore((s) => s.resumeToast);

  if (toasts.length === 0) {
    return null;
  }

  const handleActionClick = (toast: Toast): void => {
    const action = toast.action;
    if (!action) return;
    void action.onClick();
    if (action.dismissOnClick !== false) {
      removeToast(toast.id, 'action');
    }
  };

  return (
    <div
      className="toast-layer"
      role="region"
      aria-label={t('toast.regionLabel')}
      aria-live="polite"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast toast--${toast.variant}`}
          role="status"
          onMouseEnter={() => pauseToast(toast.id)}
          onMouseLeave={() => resumeToast(toast.id)}
          onFocus={() => pauseToast(toast.id)}
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            resumeToast(toast.id);
          }}
        >
          <span className="toast__message">{toast.message}</span>
          {(toast.action || toast.dismissible) && (
            <div className="toast__controls">
              {toast.action && (
                <button
                  type="button"
                  className="toast__action"
                  onClick={() => handleActionClick(toast)}
                >
                  {toast.action.label}
                </button>
              )}
              {toast.dismissible && (
                <button
                  type="button"
                  className="toast__close"
                  onClick={() => removeToast(toast.id)}
                  aria-label={t('common.close')}
                  title={t('common.close')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
