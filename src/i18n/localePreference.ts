import type { LocaleCode } from '@/i18n/types';

export type LanguageMode = 'auto' | 'manual';

export interface StoredLanguagePreference {
  language: string;
  languageMode: LanguageMode;
}

export const AUTO_LANGUAGE_VALUE = 'auto';

function normalizeLocaleCandidate(value: unknown): LocaleCode | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeLocaleKey(value: string): string {
  return value.trim().replace(/_/g, '-').toLowerCase();
}

function getLocaleBase(value: string): string {
  return normalizeLocaleKey(value).split('-')[0] ?? '';
}

function dedupeLocaleCandidates(values: readonly LocaleCode[]): LocaleCode[] {
  const seen = new Set<string>();
  const result: LocaleCode[] = [];

  for (const value of values) {
    const normalized = normalizeLocaleCandidate(value);
    if (!normalized) continue;

    const key = normalizeLocaleKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }

  return result;
}

export function normalizeLanguageMode(
  value: unknown,
  fallback: LanguageMode = 'auto'
): LanguageMode {
  if (value === 'auto' || value === 'manual') return value;
  return fallback;
}

export function getBrowserLocalePreferences(): LocaleCode[] {
  if (typeof navigator === 'undefined') {
    return [];
  }

  const candidates: LocaleCode[] = [];
  if (Array.isArray(navigator.languages)) {
    candidates.push(...navigator.languages);
  }
  if (typeof navigator.language === 'string') {
    candidates.push(navigator.language);
  }

  return dedupeLocaleCandidates(candidates);
}

export function buildLocalePreferenceCandidates(
  preference: StoredLanguagePreference,
  fallbackLocale: LocaleCode = 'en-US'
): LocaleCode[] {
  const manualLocale = normalizeLocaleCandidate(preference.language) ?? fallbackLocale;

  if (preference.languageMode === 'manual') {
    return [manualLocale];
  }

  return dedupeLocaleCandidates([...getBrowserLocalePreferences(), manualLocale, fallbackLocale]);
}

export function resolveStoredLanguagePreference(
  preference: StoredLanguagePreference,
  availableLocales: readonly LocaleCode[],
  fallbackLocale: LocaleCode = 'en-US'
): LocaleCode {
  return resolveLocaleFromPreferences(
    buildLocalePreferenceCandidates(preference, fallbackLocale),
    availableLocales,
    fallbackLocale
  );
}

export function resolveLocaleFromPreferences(
  preferredLocales: readonly LocaleCode[],
  availableLocales: readonly LocaleCode[],
  fallbackLocale: LocaleCode
): LocaleCode {
  const exactMatches = new Map<string, LocaleCode>();
  const baseMatches = new Map<string, LocaleCode>();

  for (const locale of availableLocales) {
    const normalized = normalizeLocaleCandidate(locale);
    if (!normalized) continue;

    const exactKey = normalizeLocaleKey(normalized);
    if (!exactMatches.has(exactKey)) {
      exactMatches.set(exactKey, normalized);
    }

    const baseKey = getLocaleBase(normalized);
    if (baseKey && !baseMatches.has(baseKey)) {
      baseMatches.set(baseKey, normalized);
    }
  }

  for (const locale of preferredLocales) {
    const normalized = normalizeLocaleCandidate(locale);
    if (!normalized) continue;

    const exactMatch = exactMatches.get(normalizeLocaleKey(normalized));
    if (exactMatch) return exactMatch;
  }

  for (const locale of preferredLocales) {
    const normalized = normalizeLocaleCandidate(locale);
    if (!normalized) continue;

    const baseMatch = baseMatches.get(getLocaleBase(normalized));
    if (baseMatch) return baseMatch;
  }

  const fallbackMatch = exactMatches.get(normalizeLocaleKey(fallbackLocale));
  if (fallbackMatch) return fallbackMatch;

  return availableLocales[0] ?? fallbackLocale;
}
