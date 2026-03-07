/**
 * @description 功能测试: [Feature]: Web 端支持 Blender Bridge WebSocket 模式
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
          'bridge.websocketUrl': 'WebSocket URL',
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

  it('web runtime renders websocket url instead of desktop port', async () => {
    render(React.createElement(BridgeSettings));

    expect(screen.getByLabelText('WebSocket URL')).toBeInTheDocument();
    expect(screen.queryByLabelText('Port')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.configure).toHaveBeenCalledWith({
        url: 'ws://127.0.0.1:30122',
        enableConnection: false,
      });
    });
  });

  it('editing websocket url updates settings and websocket runtime config', async () => {
    render(React.createElement(BridgeSettings));
    const input = screen.getByLabelText('WebSocket URL');

    fireEvent.change(input, { target: { value: 'ws://127.0.0.1:40122' } });

    await waitFor(() => {
      expect(useSettingsStore.getState().bridge.websocketUrl).toBe('ws://127.0.0.1:40122');
    });
    expect(mocks.configure).toHaveBeenLastCalledWith({
      url: 'ws://127.0.0.1:40122',
      enableConnection: false,
    });
  });

  it('toggling enable updates websocket runtime config without desktop invoke', async () => {
    render(React.createElement(BridgeSettings));

    fireEvent.click(screen.getByLabelText('Enable Connection'));

    await waitFor(() => {
      expect(useSettingsStore.getState().bridge.enableConnection).toBe(true);
    });
    expect(mocks.configure).toHaveBeenLastCalledWith({
      url: 'ws://127.0.0.1:30122',
      enableConnection: true,
    });
  });
});
