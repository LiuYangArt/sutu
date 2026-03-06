import {
  ArrowRight,
  ArrowUpRight,
  BookOpenText,
  Bug,
  Download,
  Languages,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { APP_DISPLAY_NAME } from '@/constants/appMeta';
import { AUTO_LANGUAGE_VALUE, resolveStoredLanguagePreference } from '@/i18n/localePreference';
import { applyLanguageSelectionAndPersist } from '@/i18n/startup';
import { useSettingsStore } from '@/stores/settings';
import packageMeta from '../../package.json';

const DESKTOP_RELEASES_URL = 'https://github.com/LiuYangArt/sutu-releases';
const REPORT_ISSUE_URL = 'https://github.com/LiuYangArt/sutu-releases/issues';
const VERSION_NOTES_URL = 'https://github.com/LiuYangArt/sutu-releases/releases';
const REPOSITORY_URL = 'https://github.com/LiuYangArt/sutu';

interface WebLandingPageProps {
  onOpenWebApp: () => void;
}

function resolveLocaleShortLabel(localeCode: string): string {
  if (localeCode.startsWith('zh')) return '简中';
  if (localeCode.startsWith('en')) return 'EN';
  return localeCode.slice(0, 2).toUpperCase();
}

export function WebLandingPage({ onOpenWebApp }: WebLandingPageProps) {
  const { availableLocales, currentLocale, t } = useI18n();
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  const languageMenuRef = useRef<HTMLDivElement | null>(null);
  const storedLanguage = useSettingsStore((state) => state.general.language);
  const languageMode = useSettingsStore((state) => state.general.languageMode);
  const currentLocaleMeta = useMemo(
    () => availableLocales.find((locale) => locale.code === currentLocale) ?? availableLocales[0],
    [availableLocales, currentLocale]
  );
  const autoPreviewLocale = useMemo(
    () =>
      resolveStoredLanguagePreference(
        {
          language: storedLanguage,
          languageMode: 'auto',
        },
        availableLocales.map((locale) => locale.code)
      ),
    [availableLocales, storedLanguage]
  );

  useEffect(() => {
    if (!languageMenuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (languageMenuRef.current?.contains(event.target)) return;
      setLanguageMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLanguageMenuOpen(false);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [languageMenuOpen]);

  const handleLocaleSelect = async (localeCode: string) => {
    if (localeCode === AUTO_LANGUAGE_VALUE && languageMode === 'auto') {
      setLanguageMenuOpen(false);
      return;
    }

    if (localeCode === currentLocale && languageMode === 'manual') {
      setLanguageMenuOpen(false);
      return;
    }

    await applyLanguageSelectionAndPersist(localeCode);
    setLanguageMenuOpen(false);
  };

  return (
    <div className="web-entry">
      <div className="web-entry__atmosphere web-entry__atmosphere--mesh" />
      <div className="web-entry__atmosphere web-entry__atmosphere--grain" />
      <div className="web-entry__atmosphere web-entry__atmosphere--streak" />
      <div className="web-entry__topbar">
        <div className="web-entry__language" ref={languageMenuRef}>
          <button
            type="button"
            className="web-entry__language-trigger"
            aria-expanded={languageMenuOpen}
            aria-haspopup="menu"
            aria-label={t('webEntry.language.switcherAria', {
              language: currentLocaleMeta?.nativeName ?? currentLocale,
            })}
            onClick={() => setLanguageMenuOpen((open) => !open)}
          >
            <Languages size={18} strokeWidth={2} />
            <span className="web-entry__language-trigger-label">
              {resolveLocaleShortLabel(currentLocale)}
            </span>
          </button>

          {languageMenuOpen ? (
            <div
              className="web-entry__language-menu"
              role="menu"
              aria-label={t('webEntry.language.menuLabel')}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={languageMode === 'auto'}
                className="web-entry__language-item"
                data-selected={languageMode === 'auto'}
                onClick={() => {
                  void handleLocaleSelect(AUTO_LANGUAGE_VALUE);
                }}
              >
                <span className="web-entry__language-item-name">
                  {t('settings.general.languageAuto')}
                </span>
                <span className="web-entry__language-item-code">{autoPreviewLocale}</span>
              </button>

              {availableLocales.map((locale) => {
                const selected = languageMode === 'manual' && locale.code === currentLocale;
                return (
                  <button
                    key={locale.code}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="web-entry__language-item"
                    data-selected={selected}
                    onClick={() => {
                      void handleLocaleSelect(locale.code);
                    }}
                  >
                    <span className="web-entry__language-item-name">{locale.nativeName}</span>
                    <span className="web-entry__language-item-code">{locale.code}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      <main className="web-entry__layout">
        <section className="web-entry__hero">
          <div className="web-entry__eyebrow">
            <Sparkles size={16} strokeWidth={1.8} />
            <span>{t('webEntry.hero.eyebrow')}</span>
          </div>

          <div className="web-entry__brand">
            <p className="web-entry__brand-latin">{APP_DISPLAY_NAME}</p>
            <p className="web-entry__brand-zh">{t('webEntry.hero.brandZh')}</p>
          </div>

          <h1 className="web-entry__title">{t('webEntry.hero.title')}</h1>
          <p className="web-entry__subtitle">{t('webEntry.hero.subtitle')}</p>
          <p className="web-entry__description">{t('webEntry.hero.description')}</p>

          <div className="web-entry__actions" aria-label={t('webEntry.hero.actionsLabel')}>
            <button
              type="button"
              className="web-entry__action web-entry__action--primary"
              onClick={onOpenWebApp}
            >
              <span>{t('webEntry.cta.openWebApp')}</span>
              <ArrowRight size={18} strokeWidth={2} />
            </button>

            <a
              className="web-entry__action web-entry__action--secondary"
              href={DESKTOP_RELEASES_URL}
              target="_blank"
              rel="noreferrer"
            >
              <span>{t('webEntry.cta.downloadDesktop')}</span>
              <Download size={18} strokeWidth={2} />
            </a>

            <a
              className="web-entry__action web-entry__action--tertiary"
              href={REPORT_ISSUE_URL}
              target="_blank"
              rel="noreferrer"
            >
              <span>{t('webEntry.cta.reportIssue')}</span>
              <Bug size={18} strokeWidth={2} />
            </a>
          </div>
        </section>

        <aside className="web-entry__aside">
          <section className="web-entry__summary-card">
            <span className="web-entry__summary-label">{t('webEntry.hero.versionLabel')}</span>
            <strong className="web-entry__summary-version">v{packageMeta.version}</strong>
          </section>

          <section className="web-entry__info-card">
            <div className="web-entry__info-heading">
              <BookOpenText size={18} strokeWidth={1.8} />
              <h2>{t('webEntry.info.versionNotes')}</h2>
            </div>
            <p>{t('webEntry.info.versionNotesBody', { version: packageMeta.version })}</p>
            <a href={VERSION_NOTES_URL} target="_blank" rel="noreferrer">
              {t('webEntry.info.versionNotesLink')}
              <ArrowUpRight size={16} strokeWidth={1.8} />
            </a>
          </section>

          <section className="web-entry__info-card">
            <div className="web-entry__info-heading">
              <TriangleAlert size={18} strokeWidth={1.8} />
              <h2>{t('webEntry.info.knownLimitations')}</h2>
            </div>
            <p>{t('webEntry.info.knownLimitationsBody')}</p>
            <ul className="web-entry__limitations">
              <li>{t('webEntry.info.knownLimitationsItemTablet')}</li>
              <li>{t('webEntry.info.knownLimitationsItemProject')}</li>
              <li>{t('webEntry.info.knownLimitationsItemPerformance')}</li>
            </ul>
          </section>

          <section className="web-entry__info-card">
            <div className="web-entry__info-heading">
              <Bug size={18} strokeWidth={1.8} />
              <h2>{t('webEntry.info.help')}</h2>
            </div>
            <p>{t('webEntry.info.helpBody')}</p>
            <a href={REPOSITORY_URL} target="_blank" rel="noreferrer">
              {t('webEntry.info.helpLink')}
              <ArrowUpRight size={16} strokeWidth={1.8} />
            </a>
          </section>
        </aside>
      </main>
    </div>
  );
}
