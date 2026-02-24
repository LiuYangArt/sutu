/**
 * @description 功能测试: [Feature]: Blender Bridge V2（Rust Native Protocol + Auto/Manual）
 * @issue #158
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { BridgeSettings } from '@/components/SettingsPanel/BridgeSettings';
import { useSettingsStore } from '@/stores/settings';
import { useI18nStore } from '@/stores/i18n';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

function seedI18n(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'common.close': 'Close',
          'settings.tab.blenderBridge': 'Blender Bridge',
          'bridge.title': 'Blender Bridge',
          'bridge.port': 'Port',
          'bridge.enableConnection': 'Enable Connection',
          'bridge.status.label': 'Status',
          'bridge.status.idle': 'Idle',
          'bridge.status.listening': 'Listening',
          'bridge.status.connected': 'Connected',
          'bridge.status.degraded': 'Degraded',
          'bridge.status.error': 'Error',
          'bridge.transport.label': 'Transport',
          'bridge.transport.shm': 'Shared Memory',
          'bridge.transport.tcpLz4': 'TCP + LZ4',
          'bridge.toast.invalidPort': 'Port must be between {{min}} and {{max}}.',
          'bridge.toast.runtimeError': 'Bridge runtime error: {{message}}',
        },
      },
    },
    availableLocales: [{ code: 'en-US', displayName: 'English', nativeName: 'English' }],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

interface MockBridgeStatus {
  state: 'disabled' | 'listening' | 'handshaking' | 'streaming' | 'recovering';
  enabled: boolean;
  mode: 'auto' | 'manual';
  port: number;
  transport: 'shm' | 'tcp_lz4' | null;
  degraded: boolean;
  sessionId: number | null;
  inflightFrames: number;
  maxInflightFrames: number;
  lastError: null | { code: string; message: string };
}

describe('[Feature]: Blender Bridge V2（Rust Native Protocol + Auto/Manual）', () => {
  beforeEach(() => {
    seedI18n();
    useSettingsStore.setState((state) => ({
      ...state,
      bridge: {
        linkMode: 'manual',
        port: 30121,
        enableConnection: false,
      },
    }));

    const idleStatus: MockBridgeStatus = {
      state: 'disabled',
      enabled: false,
      mode: 'manual',
      port: 30121,
      transport: null,
      degraded: false,
      sessionId: null,
      inflightFrames: 0,
      maxInflightFrames: 3,
      lastError: null,
    };
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(
      async (
        command: string,
        payload?: { config?: { linkMode: 'manual'; port: number; enableConnection: boolean } }
      ) => {
        if (command === 'bridge_get_status') return idleStatus;
        if (command === 'bridge_set_config') {
          const enabled = payload?.config?.enableConnection ?? idleStatus.enabled;
          return {
            ...idleStatus,
            mode: payload?.config?.linkMode ?? idleStatus.mode,
            port: payload?.config?.port ?? idleStatus.port,
            enabled,
            state: enabled ? 'listening' : 'disabled',
          } satisfies MockBridgeStatus;
        }
        throw new Error(`unexpected command: ${command}`);
      }
    );
  });

  it('渲染 Bridge 面板核心字段（port/enable）', async () => {
    render(React.createElement(BridgeSettings));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_get_status');
    });

    expect(screen.getByRole('heading', { name: 'Blender Bridge' })).toBeInTheDocument();
    expect(screen.getByLabelText('Port')).toBeInTheDocument();
    expect(screen.getByLabelText('Enable Connection')).toBeInTheDocument();
  });

  it('修改 port 会触发 bridge_set_config 且同步 settings', async () => {
    render(React.createElement(BridgeSettings));

    fireEvent.change(screen.getByLabelText('Port'), {
      target: { value: '30122' },
    });
    fireEvent.blur(screen.getByLabelText('Port'));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_set_config', {
        config: {
          linkMode: 'manual',
          port: 30122,
          enableConnection: false,
        },
      });
    });

    expect(useSettingsStore.getState().bridge).toEqual({
      linkMode: 'manual',
      port: 30122,
      enableConnection: false,
    });
  });

  it('切换 enable 会触发 bridge_set_config IPC', async () => {
    render(React.createElement(BridgeSettings));
    const toggle = screen.getByLabelText('Enable Connection');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_set_config', {
        config: {
          linkMode: 'manual',
          port: 30121,
          enableConnection: true,
        },
      });
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_set_config', {
        config: {
          linkMode: 'manual',
          port: 30121,
          enableConnection: false,
        },
      });
    });
  });

  it('切换 enable 后会同步更新 settings.bridge.enableConnection', async () => {
    render(React.createElement(BridgeSettings));
    const toggle = screen.getByLabelText('Enable Connection');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(useSettingsStore.getState().bridge.enableConnection).toBe(true);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(useSettingsStore.getState().bridge.enableConnection).toBe(false);
    });
  });
});
