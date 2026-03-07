import { openUrl } from '@/platform/adapter';
import packageJson from '../../../package.json';
import { useI18n } from '@/i18n';
import { APP_DISPLAY_NAME } from '@/constants/appMeta';
import { useToastStore } from '@/stores/toast';

const RELEASE_REPO_URL = 'https://github.com/LiuYangArt/sutu-releases/';
const DISCORD_SERVER_URL = 'https://discord.com/channels/1476589673622016032/';
const SOCIAL_LINKS = [
  { id: 'x', labelKey: 'settings.about.social.x', url: 'https://x.com/liuy' },
  {
    id: 'bilibili',
    labelKey: 'settings.about.social.bilibili',
    url: 'https://space.bilibili.com/14163336',
  },
  {
    id: 'artstation',
    labelKey: 'settings.about.social.artstation',
    url: 'https://www.artstation.com/liuyang',
  },
] as const;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function AboutSettings(): JSX.Element {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);

  const openExternalUrl = async (url: string, errorKey: string) => {
    try {
      await openUrl(url);
    } catch (error) {
      pushToast(
        t(errorKey, {
          message: getErrorMessage(error),
        }),
        { variant: 'error' }
      );
    }
  };

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.about')}</h3>

      <div className="settings-section">
        <label className="settings-label">{t('settings.about.appInfo.title')}</label>
        <div className="about-settings-card">
          <div className="about-settings-row">
            <span>{t('settings.about.appInfo.name')}</span>
            <span>{APP_DISPLAY_NAME}</span>
          </div>
          <div className="about-settings-row">
            <span>{t('settings.about.appInfo.version')}</span>
            <span>{`v${packageJson.version}`}</span>
          </div>
          <div className="about-settings-row">
            <span>{t('settings.about.appInfo.author')}</span>
            <span>{t('settings.about.appInfo.authorValue')}</span>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.about.intro.title')}</label>
        <p className="settings-description about-settings-intro">
          {t('settings.about.intro.body')}
        </p>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.about.release.title')}</label>
        <div className="settings-row settings-external-link-row">
          <span className="settings-description">{t('settings.about.release.description')}</span>
        </div>
        <button
          type="button"
          className="settings-btn settings-external-link-button"
          onClick={() => {
            void openExternalUrl(RELEASE_REPO_URL, 'settings.about.toast.openReleaseRepoFailed');
          }}
        >
          {t('settings.about.release.linkLabel')}
        </button>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.about.discord.title')}</label>
        <div className="about-settings-featured-card">
          <p className="settings-description about-settings-intro">
            {t('settings.about.discord.description')}
          </p>
          <button
            type="button"
            className="settings-btn settings-external-link-button about-settings-discord-button"
            onClick={() => {
              void openExternalUrl(DISCORD_SERVER_URL, 'settings.about.toast.openDiscordFailed');
            }}
          >
            {t('settings.about.discord.linkLabel')}
          </button>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.about.social.title')}</label>
        <div className="settings-row settings-external-link-row">
          <span className="settings-description">{t('settings.about.social.description')}</span>
        </div>
        <div className="about-settings-links">
          {SOCIAL_LINKS.map((social) => (
            <button
              key={social.id}
              type="button"
              className="settings-btn settings-external-link-button"
              onClick={() => {
                void openExternalUrl(social.url, 'settings.about.toast.openSocialLinkFailed');
              }}
            >
              {t(social.labelKey)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
