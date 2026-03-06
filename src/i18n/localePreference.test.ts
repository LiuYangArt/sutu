import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildLocalePreferenceCandidates,
  resolveLocaleFromPreferences,
} from '@/i18n/localePreference';

function setNavigatorLanguages(languages: readonly string[], language: string): void {
  Object.defineProperty(window.navigator, 'languages', {
    configurable: true,
    value: [...languages],
  });
  Object.defineProperty(window.navigator, 'language', {
    configurable: true,
    value: language,
  });
}

describe('locale preference helpers', () => {
  beforeEach(() => {
    setNavigatorLanguages(['en-US'], 'en-US');
  });

  afterEach(() => {
    setNavigatorLanguages(['en-US'], 'en-US');
  });

  it('keeps manual preference as a single explicit locale', () => {
    expect(
      buildLocalePreferenceCandidates({
        language: 'zh-CN',
        languageMode: 'manual',
      })
    ).toEqual(['zh-CN']);
  });

  it('prefers browser languages in auto mode and deduplicates candidates', () => {
    setNavigatorLanguages(['zh-Hans-CN', 'zh-CN', 'en-US'], 'zh-CN');

    expect(
      buildLocalePreferenceCandidates({
        language: 'en-US',
        languageMode: 'auto',
      })
    ).toEqual(['zh-Hans-CN', 'zh-CN', 'en-US']);
  });

  it('resolves auto preferences by variant match and falls back to English', () => {
    setNavigatorLanguages(['zh-Hans', 'fr-FR'], 'zh-CN');

    expect(
      resolveLocaleFromPreferences(
        buildLocalePreferenceCandidates({
          language: 'en-US',
          languageMode: 'auto',
        }),
        ['en-US', 'zh-CN'],
        'en-US'
      )
    ).toBe('zh-CN');

    expect(resolveLocaleFromPreferences(['fr-FR'], ['en-US', 'zh-CN'], 'en-US')).toBe('en-US');
  });
});
