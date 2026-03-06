import { initializeLocaleFromSettings } from '@/i18n/startup';
import { initializeSettings } from '@/stores/settings';

let bootstrapPromise: Promise<void> | null = null;

export async function initializeWebEntryBootstrap(): Promise<void> {
  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  bootstrapPromise = (async () => {
    await initializeSettings();
    await initializeLocaleFromSettings();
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
