/**
 * @description 功能测试: [Feature]: Web 端 Blender Bridge 已停用
 * @issue #193
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { BridgeSettings } from '@/components/SettingsPanel/BridgeSettings';
import { useI18nStore } from '@/stores/i18n';
import { useSettingsStore } from '@/stores/settings';

const mocks = vi.hoisted(() => ({
  openUrl: vi.fn(),
  isTauriRuntime: vi.fn(() => false),
  configure: vi.fn(),
  getStatus: vi.fn(),
  subscribeStatus: vi.fn(),
}));

vi.mock('@/platform/adapter', () => ({
  openUrl: mocks.openUrl,
  isTauriRuntime: mocks.isTauriRuntime,
  invoke: vi.fn(),
}));

vi.mock('@/bridge/websocketBridgeRuntime', () => ({
  getWebSocketBridgeRuntime: () => ({
    configure: mocks.configure,
    getStatus: mocks.getStatus,
    subscribeStatus: mocks.subscribeStatus,
  }),
}));

function seedI18n(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'settings.tab.blenderBridge': 'Blender Bridge',
          'bridge.enableConnection': 'Enable Connection',
          'bridge.status.label': 'Status',
          'bridge.status.idle': 'Idle',
          'bridge.status.listening': 'Listening',
          'bridge.status.connected': 'Connected',
          'bridge.status.degraded': 'Degraded',
          'bridge.status.error': 'Error',
          'bridge.transport.label': 'Transport',
          'bridge.transport.websocket': 'WebSocket',
          'bridge.plugin.title': 'Blender Plugin',
          'bridge.plugin.description':
            'Download or update the Blender plugin from the GitHub repository.',
          'bridge.plugin.linkLabel': 'Open Plugin Repository',
          'bridge.webUnsupported.title': 'Web version not supported',
          'bridge.webUnsupported.description':
            'Blender Bridge is temporarily unavailable on the web version. Use Sutu Desktop to connect the Blender plugin.',
          'bridge.webUnsupported.badge': 'Unsupported',
        },
      },
    },
    availableLocales: [{ code: 'en-US', displayName: 'English', nativeName: 'English' }],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

describe('[Feature]: Web Blender Bridge WebSocket', () => {
  beforeEach(() => {
    seedI18n();
    mocks.configure.mockReset();
    mocks.getStatus.mockReset();
    mocks.subscribeStatus.mockReset();
    mocks.getStatus.mockReturnValue({
      state: 'disabled',
      enabled: false,
      port: 30122,
      transport: 'websocket',
      degraded: false,
      sessionId: null,
      inflightFrames: 0,
      maxInflightFrames: 1,
      lastError: null,
      websocketUrl: 'ws://127.0.0.1:30122',
      clientCount: 0,
    });
    mocks.subscribeStatus.mockImplementation((listener: (status: unknown) => void) => {
      listener(mocks.getStatus());
      return () => undefined;
    });
    useSettingsStore.setState((state) => ({
      ...state,
      bridge: {
        port: 30121,
        enableConnection: false,
        websocketUrl: 'ws://127.0.0.1:30122',
      },
    }));
  });

  it('web runtime renders unsupported notice instead of bridge controls', async () => {
    render(React.createElement(BridgeSettings));

    expect(screen.getByText('Web version not supported')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Blender Bridge is temporarily unavailable on the web version. Use Sutu Desktop to connect the Blender plugin.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Unsupported')).toBeInTheDocument();
    expect(screen.queryByLabelText('WebSocket URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Enable Connection')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Port')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.configure).toHaveBeenCalledWith({
        url: 'ws://127.0.0.1:30122',
        enableConnection: false,
      });
    });
  });

  it('forces persisted web bridge enable flag back to disabled', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      bridge: {
        ...state.bridge,
        enableConnection: true,
      },
    }));

    render(React.createElement(BridgeSettings));

    await waitFor(() => {
      expect(useSettingsStore.getState().bridge.enableConnection).toBe(false);
    });
    expect(mocks.configure).toHaveBeenLastCalledWith({
      url: 'ws://127.0.0.1:30122',
      enableConnection: false,
    });
  });

  it('keeps plugin repository call-to-action visible on web', () => {
    render(React.createElement(BridgeSettings));

    expect(screen.getByText('Blender Plugin')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Plugin Repository' })).toBeInTheDocument();
  });
});
