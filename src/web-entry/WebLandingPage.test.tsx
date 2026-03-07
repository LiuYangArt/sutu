import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useI18nStore } from '@/stores/i18n';
import { useSettingsStore } from '@/stores/settings';
import { WebLandingPage } from '@/web-entry/WebLandingPage';

const settingsMocks = vi.hoisted(() => ({
  persistSettingsNow: vi.fn(async () => undefined),
}));

vi.mock('@/stores/settings', async () => {
  const actual = await vi.importActual<typeof import('@/stores/settings')>('@/stores/settings');
  return {
    ...actual,
    persistSettingsNow: settingsMocks.persistSettingsNow,
  };
});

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

describe('WebLandingPage', () => {
  beforeEach(() => {
    setNavigatorLanguages(['en-US'], 'en-US');
    useI18nStore.getState().setLocale('en-US');
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        language: 'en-US',
        languageMode: 'manual',
      },
    }));
    settingsMocks.persistSettingsNow.mockClear();
  });

  afterEach(() => {
    setNavigatorLanguages(['en-US'], 'en-US');
  });

  it('renders CTA buttons and stable external links', () => {
    render(<WebLandingPage onOpenWebApp={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Open Web App' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download Desktop' })).toHaveAttribute(
      'href',
      'https://github.com/LiuYangArt/sutu-releases'
    );
    expect(screen.getByRole('link', { name: 'Join Discord' })).toHaveAttribute(
      'href',
      'https://discord.com/channels/1476589673622016032/'
    );
    expect(screen.getByRole('link', { name: 'Report Issue' })).toHaveAttribute(
      'href',
      'https://github.com/LiuYangArt/sutu-releases/issues'
    );
    expect(screen.queryByRole('link', { name: /Open repository/i })).not.toBeInTheDocument();
  });

  it('invokes internal navigation when opening the web app', async () => {
    const user = userEvent.setup();
    const onOpenWebApp = vi.fn();

    render(<WebLandingPage onOpenWebApp={onOpenWebApp} />);

    await user.click(screen.getByRole('button', { name: 'Open Web App' }));

    expect(onOpenWebApp).toHaveBeenCalledTimes(1);
  });

  it('switches language and persists the selection immediately', async () => {
    const user = userEvent.setup();

    render(<WebLandingPage onOpenWebApp={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Language: English' }));
    await user.click(screen.getByRole('menuitemradio', { name: '简体中文 zh-CN' }));

    expect(useI18nStore.getState().currentLocale).toBe('zh-CN');
    expect(useSettingsStore.getState().general.language).toBe('zh-CN');
    expect(useSettingsStore.getState().general.languageMode).toBe('manual');
    expect(settingsMocks.persistSettingsNow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '打开 Web App' })).toBeInTheDocument();
  });

  it('does not expose auto locale mode in the language menu', async () => {
    const user = userEvent.setup();

    render(<WebLandingPage onOpenWebApp={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Language: English' }));

    expect(
      screen.queryByRole('menuitemradio', { name: /Auto \(match browser\)/i })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('menuitemradio', { name: 'English en-US' })).toBeInTheDocument();
    expect(screen.getByRole('menuitemradio', { name: '简体中文 zh-CN' })).toBeInTheDocument();
  });

  it('pins the browser-selected locale once the user explicitly chooses it', async () => {
    const user = userEvent.setup();

    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        language: 'en-US',
        languageMode: 'auto',
      },
    }));

    render(<WebLandingPage onOpenWebApp={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Language: English' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'English en-US' }));

    expect(useI18nStore.getState().currentLocale).toBe('en-US');
    expect(useSettingsStore.getState().general.language).toBe('en-US');
    expect(useSettingsStore.getState().general.languageMode).toBe('manual');
    expect(settingsMocks.persistSettingsNow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Language: English' })).toBeInTheDocument();
  });
});
