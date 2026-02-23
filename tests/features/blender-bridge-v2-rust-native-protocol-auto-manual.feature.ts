/**
 * @description 功能测试: [Feature]: Blender Bridge V2（Rust Native Protocol + Auto/Manual）
 * @issue #158
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { BridgePanel } from '@/components/BridgePanel';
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
          'bridge.title': 'Blender Bridge',
          'bridge.linkMode': 'Link Mode',
          'bridge.mode.auto': 'Auto',
          'bridge.mode.manual': 'Manual',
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
        payload?: { config?: { linkMode: 'auto' | 'manual'; port: number } }
      ) => {
        if (command === 'bridge_get_status') return idleStatus;
        if (command === 'bridge_set_config') {
          return {
            ...idleStatus,
            mode: payload?.config?.linkMode ?? idleStatus.mode,
            port: payload?.config?.port ?? idleStatus.port,
          } satisfies MockBridgeStatus;
        }
        if (command === 'bridge_enable_connection') {
          return {
            ...idleStatus,
            state: 'listening',
            enabled: true,
          } satisfies MockBridgeStatus;
        }
        if (command === 'bridge_disable_connection') return idleStatus;
        throw new Error(`unexpected command: ${command}`);
      }
    );
  });

  it('渲染 Bridge 面板核心字段（mode/port/enable）', async () => {
    render(React.createElement(BridgePanel, { isOpen: true, onClose: vi.fn() }));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_get_status');
    });

    expect(screen.getByRole('heading', { name: 'Blender Bridge' })).toBeInTheDocument();
    expect(screen.getByLabelText('Link Mode')).toBeInTheDocument();
    expect(screen.getByLabelText('Port')).toBeInTheDocument();
    expect(screen.getByLabelText('Enable Connection')).toBeInTheDocument();
  });

  it('修改 mode 与 port 会触发 bridge_set_config 且同步 settings', async () => {
    render(React.createElement(BridgePanel, { isOpen: true, onClose: vi.fn() }));

    fireEvent.change(screen.getByLabelText('Link Mode'), {
      target: { value: 'auto' },
    });

    fireEvent.change(screen.getByLabelText('Port'), {
      target: { value: '30122' },
    });
    fireEvent.blur(screen.getByLabelText('Port'));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_set_config', {
        config: {
          linkMode: 'auto',
          port: 30122,
          enableConnection: false,
        },
      });
    });

    expect(useSettingsStore.getState().bridge).toEqual({
      linkMode: 'auto',
      port: 30122,
      enableConnection: false,
    });
  });

  it('切换 enable 会触发 enable/disable IPC', async () => {
    render(React.createElement(BridgePanel, { isOpen: true, onClose: vi.fn() }));
    const toggle = screen.getByLabelText('Enable Connection');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_enable_connection');
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('bridge_disable_connection');
    });
  });

  it('切换 enable 后会同步更新 settings.bridge.enableConnection', async () => {
    render(React.createElement(BridgePanel, { isOpen: true, onClose: vi.fn() }));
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
