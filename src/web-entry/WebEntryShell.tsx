import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { APP_DISPLAY_NAME } from '@/constants/appMeta';
import App from '@/App';
import { initializeWebEntryBootstrap } from '@/web-entry/bootstrap';
import {
  getWebEntryPathname,
  navigateToWebApp,
  resolveWebEntryRuntimeKind,
  resolveWebEntryView,
} from '@/web-entry/runtime';
import { dismissStartupShell } from '@/utils/startupShell';
import { logStartupTrace, startStartupTrace } from '@/utils/startupTrace';
import './webEntry.css';

const LazyWebLandingPage = lazy(async () => ({
  default: (await import('@/web-entry/WebLandingPage')).WebLandingPage,
}));

const LazyTailFrozenBezierLab = lazy(async () => ({
  default: (await import('@/strokeLab/TailFrozenBezierLab')).TailFrozenBezierLab,
}));

const LazyLeashSplineLab = lazy(async () => ({
  default: (await import('@/strokeLab/LeashSplineLab')).LeashSplineLab,
}));

function toggleWebEntryMode(enabled: boolean): void {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('root');
  document.documentElement.classList.toggle('web-entry-mode', enabled);
  document.body.classList.toggle('web-entry-mode', enabled);
  root?.classList.toggle('web-entry-mode', enabled);
  document.title = enabled ? `${APP_DISPLAY_NAME} | Web` : APP_DISPLAY_NAME;
}

export function WebEntryShell() {
  const runtime = useMemo(() => resolveWebEntryRuntimeKind(), []);
  const [pathname, setPathname] = useState(() => getWebEntryPathname());
  const [landingReady, setLandingReady] = useState(
    () => resolveWebEntryView({ runtime, pathname: getWebEntryPathname() }) !== 'landing'
  );
  const { t } = useI18n();

  const currentView = resolveWebEntryView({ runtime, pathname });

  useEffect(() => {
    logStartupTrace('web-entry shell mounted', {
      runtime,
      pathname: getWebEntryPathname(),
      current_view: currentView,
    });
  }, [currentView, runtime]);

  useEffect(() => {
    if (runtime !== 'web') return;

    const handlePopState = () => {
      setPathname(getWebEntryPathname());
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [runtime]);

  useEffect(() => {
    const shouldEnableWebEntryMode = runtime === 'web' && currentView === 'landing';
    toggleWebEntryMode(shouldEnableWebEntryMode);
    return () => {
      toggleWebEntryMode(false);
    };
  }, [currentView, runtime]);

  useEffect(() => {
    if (runtime !== 'web' || currentView !== 'landing') {
      setLandingReady(true);
      return;
    }

    let cancelled = false;
    setLandingReady(false);

    const finishLandingPerf = startStartupTrace('web-entry landing bootstrap', {
      runtime,
      pathname,
    });
    void initializeWebEntryBootstrap()
      .catch((error) => {
        console.warn('[WebEntry] Failed to initialize landing prerequisites', error);
      })
      .finally(() => {
        finishLandingPerf({ cancelled });
        if (!cancelled) {
          setLandingReady(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentView, runtime]);

  useEffect(() => {
    if (currentView === 'app') return;
    if (!landingReady) return;
    dismissStartupShell();
  }, [currentView, landingReady]);

  const handleOpenWebApp = useCallback(() => {
    setPathname(navigateToWebApp());
  }, []);

  const loadingFallback = (
    <div className="loading">
      <span>{t('app.loading', { appName: APP_DISPLAY_NAME })}</span>
    </div>
  );

  if (currentView === 'app') {
    return <App />;
  }

  if (currentView === 'stroke-lab') {
    return (
      <Suspense fallback={loadingFallback}>
        <LazyTailFrozenBezierLab />
      </Suspense>
    );
  }

  if (currentView === 'stroke-lab-leash') {
    return (
      <Suspense fallback={loadingFallback}>
        <LazyLeashSplineLab />
      </Suspense>
    );
  }

  if (!landingReady) {
    return loadingFallback;
  }

  return (
    <Suspense fallback={loadingFallback}>
      <LazyWebLandingPage onOpenWebApp={handleOpenWebApp} />
    </Suspense>
  );
}
