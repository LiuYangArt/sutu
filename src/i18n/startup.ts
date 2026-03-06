import { buildLocalePreferenceCandidates } from '@/i18n/localePreference';
import type { LocaleCode } from '@/i18n/types';
import { initializeI18n, useI18nStore } from '@/stores/i18n';
import { persistSettingsNow, useSettingsStore } from '@/stores/settings';

export async function initializeLocaleFromSettings(): Promise<string> {
  const state = useSettingsStore.getState();
  const resolvedLocale = await initializeI18n(
    buildLocalePreferenceCandidates({
      language: state.general.language,
      languageMode: state.general.languageMode,
    })
  );

  if (resolvedLocale !== state.general.language) {
    useSettingsStore.getState().setLanguage(resolvedLocale);
  }

  return resolvedLocale;
}

export function applyLanguageSelection(selectedLanguage: string): LocaleCode {
  const settings = useSettingsStore.getState();
  const resolvedLocale = useI18nStore.getState().setLocale(selectedLanguage);

  settings.setLanguageMode('manual');
  settings.setLanguage(resolvedLocale);

  return resolvedLocale;
}

export async function applyLanguageSelectionAndPersist(
  selectedLanguage: string
): Promise<LocaleCode> {
  const resolvedLocale = applyLanguageSelection(selectedLanguage);
  await persistSettingsNow();
  return resolvedLocale;
}
