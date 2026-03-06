import { AUTO_LANGUAGE_VALUE, buildLocalePreferenceCandidates } from '@/i18n/localePreference';
import type { LocaleCode } from '@/i18n/types';
import { initializeI18n, useI18nStore } from '@/stores/i18n';
import { persistSettingsNow, useSettingsStore } from '@/stores/settings';

function resolveLocaleSelection(
  selectedLanguage: string,
  storedLanguage: string
): LocaleCode | readonly LocaleCode[] {
  if (selectedLanguage === AUTO_LANGUAGE_VALUE) {
    return buildLocalePreferenceCandidates({
      language: storedLanguage,
      languageMode: 'auto',
    });
  }

  return selectedLanguage;
}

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
  const nextMode = selectedLanguage === AUTO_LANGUAGE_VALUE ? 'auto' : 'manual';
  const resolvedLocale = useI18nStore
    .getState()
    .setLocale(resolveLocaleSelection(selectedLanguage, settings.general.language));

  settings.setLanguageMode(nextMode);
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
