import { useI18n } from './i18n';
import { useFileStore } from './stores/file';

export function FileOpenProgressOverlay(): JSX.Element | null {
  const { t } = useI18n();
  const isLoading = useFileStore((state) => state.isLoading);
  const loadingPhase = useFileStore((state) => state.loadingPhase);

  if (!isLoading) {
    return null;
  }

  return (
    <div className="file-open-progress-overlay" role="status" aria-live="polite">
      <div className="file-open-progress-card">
        <div className="file-open-progress-spinner" aria-hidden="true" />
        <div>
          <div className="file-open-progress-title">{t('fileOpenProgress.title')}</div>
          <div className="file-open-progress-message">
            {t(`fileOpenProgress.phase.${loadingPhase ?? 'opening'}`)}
          </div>
        </div>
      </div>
    </div>
  );
}
