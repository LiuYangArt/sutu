import { Loader2 } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '@/i18n';
import { useAppExitStore } from '@/stores/appExit';
import './AppExitOverlay.css';

interface AppExitOverlayProps {
  onSaveAs?: () => void;
  onRetry: () => void;
  onCancelExit: () => void;
}

export function AppExitOverlay({
  onSaveAs,
  onRetry,
  onCancelExit,
}: AppExitOverlayProps): JSX.Element | null {
  const { t } = useI18n();
  const { phase, errorMessage } = useAppExitStore(
    useShallow((state) => ({
      phase: state.phase,
      errorMessage: state.errorMessage,
    }))
  );

  if (phase === 'idle') return null;

  const isSaving = phase === 'saving';

  return (
    <div className="app-exit-overlay" role="presentation">
      <div
        className="app-exit-overlay-panel mica-panel"
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="app-exit-overlay-body">
          {isSaving ? (
            <Loader2 className="app-exit-overlay-spinner" size={20} aria-hidden="true" />
          ) : null}
          <h2>{t(isSaving ? 'appExit.savingTitle' : 'appExit.errorTitle')}</h2>
          <div className="app-exit-overlay-message">
            {t(isSaving ? 'appExit.savingMessage' : 'appExit.errorMessage')}
          </div>
          {!isSaving && errorMessage ? (
            <div className="app-exit-overlay-error-detail">{errorMessage}</div>
          ) : null}
          {!isSaving ? (
            <div className="app-exit-overlay-actions">
              <button
                className="app-exit-overlay-btn"
                data-testid="exit-cancel"
                onClick={onCancelExit}
                type="button"
              >
                {t('appExit.cancelExit')}
              </button>
              {onSaveAs && (
                <button
                  type="button"
                  data-testid="exit-save-as"
                  className="app-exit-overlay-btn"
                  onClick={onSaveAs}
                >
                  {t('appExit.saveAs')}
                </button>
              )}
              <button className="app-exit-overlay-btn primary" onClick={onRetry} type="button">
                {t('appExit.retry')}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
