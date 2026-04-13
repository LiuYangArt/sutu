import { initializeLocaleFromSettings } from '@/i18n/startup';
import { initializeSettings } from '@/stores/settings';
import { startStartupTrace } from '@/utils/startupTrace';

let bootstrapPromise: Promise<void> | null = null;

export async function initializeWebEntryBootstrap(): Promise<void> {
  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  bootstrapPromise = (async () => {
    const finishBootstrapPerf = startStartupTrace('web-entry bootstrap');
    const finishSettingsPerf = startStartupTrace('web-entry bootstrap settings');
    await initializeSettings();
    finishSettingsPerf();
    const finishLocalePerf = startStartupTrace('web-entry bootstrap locale');
    await initializeLocaleFromSettings();
    finishLocalePerf();
    finishBootstrapPerf();
  })();

  try {
    await bootstrapPromise;
  } catch (error) {
    bootstrapPromise = null;
    throw error;
  }
}

export function resetWebEntryBootstrapForTests(): void {
  bootstrapPromise = null;
}
