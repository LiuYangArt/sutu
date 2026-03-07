import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AboutSettings } from '../AboutSettings';
import { useI18nStore } from '@/stores/i18n';

vi.mock('@/platform/adapter', () => ({
  openUrl: vi.fn(async () => undefined),
}));

function seedI18nState(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'settings.tab.about': 'About',
          'settings.about.appInfo.title': 'Application',
          'settings.about.appInfo.name': 'Name',
          'settings.about.appInfo.version': 'Version',
          'settings.about.appInfo.author': 'Author',
          'settings.about.appInfo.authorValue': 'Liu Yang',
          'settings.about.intro.title': 'Overview',
          'settings.about.intro.body':
            'Sutu is a lightweight drawing app focused on a smooth digital painting experience.',
          'settings.about.release.title': 'Releases',
          'settings.about.release.description':
            'Download installers and packaged builds from the releases repository.',
          'settings.about.release.linkLabel': 'Open Releases Repository',
          'settings.about.discord.title': 'Discord Support',
          'settings.about.discord.description':
            'Join the Discord server to report bugs, submit feature requests, and contact the support bot.',
          'settings.about.discord.linkLabel': 'Open Discord Server',
          'settings.about.social.title': 'Social Media',
          'settings.about.social.description': 'Follow my other social platforms.',
          'settings.about.social.x': 'X (Twitter)',
          'settings.about.social.bilibili': 'Bilibili',
          'settings.about.social.artstation': 'ArtStation',
        },
      },
    },
    availableLocales: [{ code: 'en-US', displayName: 'English', nativeName: 'English' }],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

describe('AboutSettings', () => {
  beforeEach(() => {
    seedI18nState();
  });

  it('renders Discord as a dedicated support section separate from other social links', () => {
    render(<AboutSettings />);

    expect(screen.getByText('Discord Support')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Discord Server' })).toBeInTheDocument();
    expect(screen.getByText('Social Media')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'X (Twitter)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bilibili' })).toBeInTheDocument();
  });
});
