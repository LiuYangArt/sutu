import { Suspense } from 'react';
import type { ArtboardCanvasEntryState, ArtboardLinkedSessionState } from '@/artboard/types';
import { LazyCanvas } from './appLazyComponents';
import { useI18n } from './i18n';

interface AppCanvasWorkspaceProps {
  isBackground: boolean;
  linkedSession: ArtboardLinkedSessionState | null;
  canvasEntryState: ArtboardCanvasEntryState;
  canvasHydrationError: string | null;
}

export function AppCanvasWorkspace(props: AppCanvasWorkspaceProps): JSX.Element {
  const { t } = useI18n();
  const showCanvasEntryOverlay =
    !props.isBackground &&
    props.linkedSession &&
    (props.canvasEntryState === 'shell-ready' ||
      props.canvasEntryState === 'hydrating-layers' ||
      props.canvasEntryState === 'failed');
  const canvasLoadingFallback = (
    <div className="canvas-entry-overlay">
      <div className="canvas-entry-overlay__card">
        <div className="canvas-entry-overlay__title">{t('artboard.canvasLoading.title')}</div>
        <div className="canvas-entry-overlay__message">{t('artboard.canvasLoading.preparing')}</div>
      </div>
    </div>
  );

  return (
    <main
      className={`workspace${props.isBackground ? ' workspace--background-canvas' : ''}`}
      aria-hidden={props.isBackground ? true : undefined}
    >
      <Suspense fallback={props.isBackground ? null : canvasLoadingFallback}>
        <LazyCanvas />
      </Suspense>
      {showCanvasEntryOverlay ? (
        <div
          className={`canvas-entry-overlay ${props.canvasEntryState === 'failed' ? 'is-error' : ''}`}
        >
          <div className="canvas-entry-overlay__card">
            <div className="canvas-entry-overlay__title">
              {props.canvasEntryState === 'failed'
                ? t('artboard.canvasLoading.failedTitle')
                : t('artboard.canvasLoading.title')}
            </div>
            <div className="canvas-entry-overlay__message">
              {props.canvasEntryState === 'failed'
                ? props.canvasHydrationError || t('artboard.canvasLoading.failedMessage')
                : props.canvasEntryState === 'hydrating-layers'
                  ? t('artboard.canvasLoading.hydrating')
                  : t('artboard.canvasLoading.loadingProject')}
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
