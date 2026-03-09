import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SettingsPanel } from '../index';
import { useSettingsStore } from '@/stores/settings';
import { useI18nStore } from '@/stores/i18n';

function seedI18nState(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'settings.title': 'Settings',
          'settings.tab.appearance': 'Appearance',
          'settings.tab.about': 'About',
          'settings.tab.blenderBridge': 'Blender Bridge',
          'settings.tab.general': 'General',
          'settings.tab.shortcutKeys': 'Shortcut Keys',
          'settings.tab.brush': 'Brush',
          'settings.tab.tablet': 'Tablet',
          'settings.general.language': 'Language',
          'settings.general.languageDesc': 'UI language',
          'settings.general.autoSave': 'Autosave',
          'settings.general.autoSaveDesc': 'Save every N minutes',
          'settings.general.continuousWebDraftAutosave': 'Continuous web draft autosave',
          'settings.general.continuousWebDraftAutosaveDesc':
            'Web only: when disabled, stop the periodic autosave tick and the dirty-after-3-seconds browser draft checkpoint during drawing.',
          'settings.general.startup': 'Startup',
          'settings.general.openLastFileOnStartup': 'Open last file on startup',
          'settings.general.openLastFileOnStartupDesktopDesc':
            'Desktop: reopen the last file or autosave temp when available.',
          'settings.general.openLastFileOnStartupWebDesc':
            'Web: restore the last browser draft saved for this site.',
        },
      },
      'zh-CN': {
        meta: { code: 'zh-CN', displayName: '简体中文', nativeName: '简体中文' },
        source: 'builtin',
        messages: {
          'settings.title': '设置',
          'settings.tab.appearance': '外观',
          'settings.tab.about': '关于',
          'settings.tab.blenderBridge': 'Blender 桥接',
          'settings.tab.general': '通用',
          'settings.tab.shortcutKeys': '快捷键',
          'settings.tab.brush': '画笔',
          'settings.tab.tablet': '数位板',
          'settings.general.language': '语言',
          'settings.general.languageDesc': '界面语言',
          'settings.general.autoSave': '自动保存',
          'settings.general.autoSaveDesc': '每 N 分钟保存',
          'settings.general.continuousWebDraftAutosave': '持续保存 Web 草稿',
          'settings.general.continuousWebDraftAutosaveDesc':
            '仅 Web 端：关闭后，绘制过程中不再触发按分钟自动保存，也不再触发文档变脏 3 秒后的浏览器草稿 checkpoint。',
          'settings.general.startup': '启动',
          'settings.general.openLastFileOnStartup': '启动时打开最近文件',
          'settings.general.openLastFileOnStartupDesktopDesc':
            '桌面端：启动时尽量重新打开上次文件或自动保存临时文件。',
          'settings.general.openLastFileOnStartupWebDesc':
            'Web 端：启动时恢复当前站点上次保存的浏览器草稿。',
        },
      },
      'ja-JP': {
        meta: { code: 'ja-JP', displayName: '日本語', nativeName: '日本語' },
        source: 'external',
        messages: {
          'settings.title': '設定',
        },
      },
    },
    availableLocales: [
      { code: 'en-US', displayName: 'English', nativeName: 'English' },
      { code: 'zh-CN', displayName: '简体中文', nativeName: '简体中文' },
      { code: 'ja-JP', displayName: '日本語', nativeName: '日本語' },
    ],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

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

describe('SettingsPanel language selector', () => {
  let consoleErrorSpy: { mockRestore: () => void };

  beforeEach(() => {
    vi.useFakeTimers();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setNavigatorLanguages(['en-US'], 'en-US');
    seedI18nState();
    useSettingsStore.setState((state) => ({
      ...state,
      isOpen: true,
      activeTab: 'general',
      general: {
        ...state.general,
        language: 'en-US',
        languageMode: 'manual',
        enableContinuousWebDraftAutosave: true,
      },
    }));
  });

  afterEach(() => {
    cleanup();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    consoleErrorSpy.mockRestore();
    act(() => {
      useSettingsStore.setState((state) => ({
        ...state,
        isOpen: false,
        activeTab: 'appearance',
      }));
    });
  });

  it('renders dynamic locale options from i18n store and syncs selected language', () => {
    render(<SettingsPanel />);

    const languageSelect = screen.getByLabelText('Language');
    expect(screen.getByRole('option', { name: 'English (English)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '简体中文 (简体中文)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '日本語 (日本語)' })).toBeInTheDocument();

    act(() => {
      fireEvent.change(languageSelect, { target: { value: 'zh-CN' } });
      vi.runOnlyPendingTimers();
    });

    expect(useSettingsStore.getState().general.language).toBe('zh-CN');
    expect(useI18nStore.getState().currentLocale).toBe('zh-CN');
  });

  it('does not render an explicit auto option and switches from auto to manual on selection', () => {
    useI18nStore.setState((state) => ({
      ...state,
      currentLocale: 'zh-CN',
    }));
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        language: 'zh-CN',
        languageMode: 'auto',
      },
    }));

    render(<SettingsPanel />);

    expect(
      screen.queryByRole('option', { name: /Auto \(match browser\)/i })
    ).not.toBeInTheDocument();

    act(() => {
      fireEvent.change(screen.getByLabelText('语言'), {
        target: { value: 'en-US' },
      });
      vi.runOnlyPendingTimers();
    });

    expect(useSettingsStore.getState().general.language).toBe('en-US');
    expect(useSettingsStore.getState().general.languageMode).toBe('manual');
    expect(useI18nStore.getState().currentLocale).toBe('en-US');
  });

  it('shows web startup restore hint in browser runtime', () => {
    render(<SettingsPanel />);

    expect(
      screen.getByText('Web: restore the last browser draft saved for this site.')
    ).toBeInTheDocument();
  });

  it('shows the web-only continuous draft autosave toggle and syncs it to settings', () => {
    render(<SettingsPanel />);

    const toggle = screen.getByLabelText('Continuous web draft autosave') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(
      screen.getByText(
        'Web only: when disabled, stop the periodic autosave tick and the dirty-after-3-seconds browser draft checkpoint during drawing.'
      )
    ).toBeInTheDocument();

    act(() => {
      fireEvent.click(toggle);
      vi.runOnlyPendingTimers();
    });

    expect(useSettingsStore.getState().general.enableContinuousWebDraftAutosave).toBe(false);
  });
});
