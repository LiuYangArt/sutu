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
          'settings.general.autoSaveDesc': 'Desktop: save the current document every N minutes',
          'settings.general.desktopWorkspaceCheckpointLimit': 'Desktop checkpoint count',
          'settings.general.desktopWorkspaceCheckpointLimitDesc':
            'Desktop only: keep this many recent autosave checkpoints in the recovery menu.',
          'settings.general.enableSutuInternalCheckpoints': 'Enable .sutu internal checkpoints',
          'settings.general.enableSutuInternalCheckpointsDesc':
            'Desktop .sutu only: keep autosave and manual-save checkpoints inside the .sutu file for the recovery menu.',
          'settings.general.continuousWebDraftAutosave': 'Continuous web draft autosave',
          'settings.general.continuousWebDraftAutosaveDesc':
            'Web only: save browser drafts after stroke end or an idle window instead of interrupting active drawing.',
          'settings.general.webDraftAutosaveIntervalSeconds': 'Web draft save interval',
          'settings.general.webDraftAutosaveIntervalSecondsDesc':
            'Web only: minimum seconds between background draft saves.',
          'settings.general.startup': 'Startup',
          'settings.general.openLastFileOnStartup': 'Open last file on startup',
          'settings.general.openLastFileOnStartupDesktopDesc':
            'Desktop: reopen the last file or autosave temp when available.',
          'settings.general.openLastFileOnStartupWebDesc':
            'Web: restore the last browser draft saved for this site.',
          'bridge.webUnsupported.title': 'Web version not supported',
          'bridge.webUnsupported.description':
            'Blender Bridge is temporarily unavailable on the web version. Use Sutu Desktop to connect the Blender plugin.',
          'bridge.webUnsupported.badge': 'Unsupported',
          'bridge.status.label': 'Status',
          'bridge.plugin.title': 'Blender Plugin',
          'bridge.plugin.description':
            'Download or update the Blender plugin from the GitHub repository.',
          'bridge.plugin.linkLabel': 'Open Plugin Repository',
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
          'settings.general.autoSaveDesc': '桌面端：每 N 分钟自动保存当前文档',
          'settings.general.desktopWorkspaceCheckpointLimit': '桌面 Checkpoint 保留数',
          'settings.general.desktopWorkspaceCheckpointLimitDesc':
            '仅桌面端：恢复菜单里保留最近几个自动保存 Checkpoint。',
          'settings.general.enableSutuInternalCheckpoints': '启用 .sutu 内部 Checkpoint',
          'settings.general.enableSutuInternalCheckpointsDesc':
            '仅桌面 .sutu：在 .sutu 文件内部保留自动保存和手动保存 Checkpoint，供恢复菜单使用。',
          'settings.general.continuousWebDraftAutosave': '持续保存 Web 草稿',
          'settings.general.continuousWebDraftAutosaveDesc':
            '仅 Web 端：优先在笔划结束或出现空闲窗口后保存浏览器草稿，避免打断连续绘制。',
          'settings.general.webDraftAutosaveIntervalSeconds': 'Web 草稿保存间隔',
          'settings.general.webDraftAutosaveIntervalSecondsDesc':
            '仅 Web 端：两次后台草稿保存之间的最小秒数。',
          'settings.general.startup': '启动',
          'settings.general.openLastFileOnStartup': '启动时打开最近文件',
          'settings.general.openLastFileOnStartupDesktopDesc':
            '桌面端：启动时尽量重新打开上次文件或自动保存临时文件。',
          'settings.general.openLastFileOnStartupWebDesc':
            'Web 端：启动时恢复当前站点上次保存的浏览器草稿。',
          'bridge.webUnsupported.title': '网页版不支持',
          'bridge.webUnsupported.description':
            '网页版暂不支持 Blender Bridge。请使用 Sutu 桌面版连接 Blender 插件。',
          'bridge.webUnsupported.badge': '暂不支持',
          'bridge.status.label': '状态',
          'bridge.plugin.title': 'Blender 插件',
          'bridge.plugin.description': '从 GitHub 仓库下载或更新 Blender 插件。',
          'bridge.plugin.linkLabel': '打开插件仓库',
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
        enableSutuInternalCheckpoints: false,
        enableContinuousWebDraftAutosave: true,
        webDraftAutosaveIntervalSeconds: 10,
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
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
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
      screen.queryByText('Desktop: save the current document every N minutes')
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Web only: save browser drafts after stroke end or an idle window instead of interrupting active drawing.'
      )
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Web draft save interval')).toHaveValue(10);
    expect(screen.getAllByRole('spinbutton')).toHaveLength(1);

    act(() => {
      fireEvent.click(toggle);
      fireEvent.change(screen.getByLabelText('Web draft save interval'), {
        target: { value: '12' },
      });
      fireEvent.blur(screen.getByLabelText('Web draft save interval'));
      vi.runOnlyPendingTimers();
    });

    expect(useSettingsStore.getState().general.enableContinuousWebDraftAutosave).toBe(false);
    expect(useSettingsStore.getState().general.webDraftAutosaveIntervalSeconds).toBe(12);
  });

  it('shows the desktop-only .sutu internal checkpoint toggle and syncs it to settings', () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });

    render(<SettingsPanel />);

    const toggle = screen.getByLabelText('Enable .sutu internal checkpoints') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(
      screen.getByText(
        'Desktop .sutu only: keep autosave and manual-save checkpoints inside the .sutu file for the recovery menu.'
      )
    ).toBeInTheDocument();

    act(() => {
      fireEvent.click(toggle);
      vi.runOnlyPendingTimers();
    });

    expect(useSettingsStore.getState().general.enableSutuInternalCheckpoints).toBe(true);
  });
  it('shows blender bridge as unsupported in browser runtime', () => {
    useSettingsStore.setState((state) => ({
      ...state,
      activeTab: 'blenderBridge',
      bridge: {
        ...state.bridge,
        enableConnection: true,
      },
    }));

    render(<SettingsPanel />);

    expect(screen.getByText('Web version not supported')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Blender Bridge is temporarily unavailable on the web version. Use Sutu Desktop to connect the Blender plugin.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Unsupported')).toBeInTheDocument();
    expect(screen.queryByLabelText('WebSocket URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Enable Connection')).not.toBeInTheDocument();
  });
});
