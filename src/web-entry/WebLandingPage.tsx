import { Languages } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { applyLanguageSelectionAndPersist } from '@/i18n/startup';
import { useSettingsStore } from '@/stores/settings';

const DESKTOP_RELEASES_URL = 'https://github.com/LiuYangArt/sutu-releases';
const DISCORD_SERVER_URL = 'https://discord.gg/nuW2KAkJEj';
const SHOW_WEB_ENTRY_DISCORD_CARD = false;

interface WebLandingPageProps {
  onOpenWebApp: () => void;
}

function resolveLocaleShortLabel(localeCode: string): string {
  if (localeCode.startsWith('zh')) return '简中';
  if (localeCode.startsWith('en')) return 'EN';
  return localeCode.slice(0, 2).toUpperCase();
}

export function WebLandingPage({ onOpenWebApp }: WebLandingPageProps): JSX.Element {
  const { availableLocales, currentLocale, t } = useI18n();
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  const languageMenuRef = useRef<HTMLDivElement | null>(null);
  const languageMode = useSettingsStore((state) => state.general.languageMode);
  const isEnglishLocale = currentLocale.startsWith('en');
  const currentLocaleMeta = useMemo(
    () => availableLocales.find((locale) => locale.code === currentLocale) ?? availableLocales[0],
    [availableLocales, currentLocale]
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

  const handleLocaleSelect = async (localeCode: string): Promise<void> => {
    if (localeCode === currentLocale && languageMode === 'manual') {
      setLanguageMenuOpen(false);
      return;
    }

    await applyLanguageSelectionAndPersist(localeCode);
    setLanguageMenuOpen(false);
  };

  return (
    <div className={`web-entry${isEnglishLocale ? ' web-entry--latin' : ''}`}>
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
              {availableLocales.map((locale) => {
                const selected = locale.code === currentLocale;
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
        <section className="web-entry__panel web-entry__panel--light">
          <div className="web-entry__intro">
            <div className="web-entry__brand">
              <p className="web-entry__brand-latin">SUTU</p>
              <p className="web-entry__brand-zh">{t('webEntry.hero.brandZh')}</p>
            </div>

            <h1 className="web-entry__title">{t('webEntry.hero.title')}</h1>
            <p className="web-entry__subtitle">{t('webEntry.hero.subtitle')}</p>
            <ul
              className="web-entry__feature-list"
              aria-label={t('webEntry.hero.featureListLabel')}
            >
              <li>{t('webEntry.hero.featureInstant')}</li>
              <li>{t('webEntry.hero.featureAbr')}</li>
              <li>{t('webEntry.hero.featureBrushAttributes')}</li>
            </ul>
          </div>

          <section className="web-entry__tips-card" aria-labelledby="web-entry-tips-title">
            <h2 id="web-entry-tips-title" className="web-entry__tips-title">
              {t('webEntry.info.knownLimitations')}
            </h2>
            <p>{t('webEntry.info.knownLimitationsItemTablet')}</p>
            <p>{t('webEntry.info.knownLimitationsItemPerformance')}</p>
            <p>{t('webEntry.info.knownLimitationsItemPressure')}</p>
          </section>
        </section>

        <section className="web-entry__panel web-entry__panel--dark">
          <div className="web-entry__action-group">
            <div className="web-entry__actions" aria-label={t('webEntry.hero.actionsLabel')}>
              <div className="web-entry__action-stack">
                <button
                  type="button"
                  className="web-entry__action web-entry__action--primary"
                  onClick={onOpenWebApp}
                >
                  <span>{t('webEntry.cta.openWebApp')}</span>
                </button>
                <p className="web-entry__action-note">{t('webEntry.hero.eyebrow')}</p>
              </div>

              <a
                className="web-entry__action web-entry__action--secondary"
                href={DESKTOP_RELEASES_URL}
                target="_blank"
                rel="noreferrer"
              >
                <span>{t('webEntry.cta.downloadDesktop')}</span>
              </a>
            </div>
          </div>

          {SHOW_WEB_ENTRY_DISCORD_CARD ? (
            <a
              className="web-entry__discord-card"
              href={DISCORD_SERVER_URL}
              target="_blank"
              rel="noreferrer"
              aria-label={t('webEntry.info.discord.linkLabel')}
            >
              <h2>{t('webEntry.info.discord.title')}</h2>
              <p>{t('webEntry.info.discord.body')}</p>
            </a>
          ) : null}
        </section>

        <aside className="web-entry__panel web-entry__panel--blank" aria-hidden="true" />
      </main>
    </div>
  );
}
