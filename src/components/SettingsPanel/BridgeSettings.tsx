import { useEffect, useState } from 'react';
import { getWebSocketBridgeRuntime } from '@/bridge/websocketBridgeRuntime';
import type { BridgeRuntimeStatus } from '@/bridge/types';
import { invoke, isTauriRuntime, openUrl } from '@/platform/adapter';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { useToastStore } from '@/stores/toast';

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const BRIDGE_PLUGIN_REPO_URL = 'https://github.com/LiuYangArt/sutu-blender-bridge';

interface BridgeConfigPayload {
  port: number;
  enableConnection: boolean;
  websocketUrl: string;
}

function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed)) return null;
  if (parsed < MIN_PORT || parsed > MAX_PORT) return null;
  return parsed;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeStatusLabelKey(status: BridgeRuntimeStatus | null): string {
  if (!status) return 'bridge.status.idle';
  if (status.lastError) return 'bridge.status.error';
  if (status.degraded) return 'bridge.status.degraded';
  if (status.state === 'streaming') return 'bridge.status.connected';
  if (status.state === 'disabled') return 'bridge.status.idle';
  return 'bridge.status.listening';
}

function resolveStatusToneClass(statusLabelKey: string): string {
  if (statusLabelKey === 'bridge.status.error') {
    return 'bridge-settings-status-pill--error';
  }
  if (statusLabelKey === 'bridge.status.degraded') {
    return 'bridge-settings-status-pill--degraded';
  }
  if (statusLabelKey === 'bridge.status.connected') {
    return 'bridge-settings-status-pill--connected';
  }
  return 'bridge-settings-status-pill--idle';
}

function resolveTransportLabel(
  status: BridgeRuntimeStatus | null,
  t: ReturnType<typeof useI18n>['t']
): string {
  if (!status?.transport) return '-';
  if (status.transport === 'shm') {
    return t('bridge.transport.shm');
  }
  if (status.transport === 'tcp_lz4') {
    return t('bridge.transport.tcpLz4');
  }
  return t('bridge.transport.websocket');
}

export function BridgeSettings(): JSX.Element {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const bridge = useSettingsStore((s) => s.bridge);
  const setBridge = useSettingsStore((s) => s.setBridge);

  const [portInput, setPortInput] = useState(String(bridge.port));
  const [enableConnection, setEnableConnection] = useState(bridge.enableConnection);
  const [isMutating, setIsMutating] = useState(false);
  const [status, setStatus] = useState<BridgeRuntimeStatus | null>(null);

  const statusLabelKey = normalizeStatusLabelKey(status);
  const statusToneClass = resolveStatusToneClass(statusLabelKey);
  const transportLabel = resolveTransportLabel(status, t);

  function syncWebSocketRuntime(nextWebSocketUrl: string, nextEnableConnection: boolean): void {
    const runtime = getWebSocketBridgeRuntime();
    runtime.configure({
      url: nextWebSocketUrl,
      enableConnection: nextEnableConnection,
    });
    setStatus(runtime.getStatus());
  }

  useEffect(() => {
    setPortInput(String(bridge.port));
    setEnableConnection(bridge.enableConnection);
  }, [bridge.port, bridge.enableConnection]);

  useEffect(() => {
    if (isTauriRuntime()) {
      const loadStatus = async () => {
        try {
          const nextStatus = await invoke<BridgeRuntimeStatus>('bridge_get_status');
          setStatus(nextStatus);
        } catch {
          // Keep stale status on load failure.
        }
      };

      void loadStatus();
      return;
    }

    syncWebSocketRuntime(bridge.websocketUrl, bridge.enableConnection);
    return getWebSocketBridgeRuntime().subscribeStatus((nextStatus) => {
      setStatus(nextStatus);
    });
  }, [bridge.enableConnection, bridge.websocketUrl]);

  async function applyConfig(nextConfig: BridgeConfigPayload): Promise<void> {
    setBridge(nextConfig);
    if (!isTauriRuntime()) {
      syncWebSocketRuntime(nextConfig.websocketUrl, nextConfig.enableConnection);
      return;
    }
    try {
      const nextStatus = await invoke<BridgeRuntimeStatus>('bridge_set_config', {
        config: {
          port: nextConfig.port,
          enableConnection: nextConfig.enableConnection,
        },
      });
      setStatus(nextStatus);
    } catch (error) {
      pushToast(
        t('bridge.toast.runtimeError', {
          message: getErrorMessage(error),
        }),
        { variant: 'error' }
      );
    }
  }

  const commitPort = async () => {
    if (!isTauriRuntime()) return;
    const parsed = parsePort(portInput);
    if (parsed === null) {
      pushToast(
        t('bridge.toast.invalidPort', {
          min: MIN_PORT,
          max: MAX_PORT,
        }),
        { variant: 'error' }
      );
      setPortInput(String(bridge.port));
      return;
    }

    await applyConfig({
      port: parsed,
      enableConnection,
      websocketUrl: bridge.websocketUrl,
    });
  };

  const handleEnableChange = async (checked: boolean) => {
    setIsMutating(true);
    setEnableConnection(checked);
    const nextConfig: BridgeConfigPayload = {
      port: parsePort(portInput) ?? bridge.port,
      enableConnection: checked,
      websocketUrl: bridge.websocketUrl,
    };

    setBridge(nextConfig);
    if (!isTauriRuntime()) {
      syncWebSocketRuntime(nextConfig.websocketUrl, checked);
      setIsMutating(false);
      return;
    }
    try {
      const nextStatus = await invoke<BridgeRuntimeStatus>('bridge_set_config', {
        config: {
          port: nextConfig.port,
          enableConnection: nextConfig.enableConnection,
        },
      });
      setStatus(nextStatus);
    } catch (error) {
      setEnableConnection(!checked);
      setBridge({ enableConnection: !checked });
      pushToast(
        t('bridge.toast.runtimeError', {
          message: getErrorMessage(error),
        }),
        { variant: 'error' }
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleOpenPluginRepository = async () => {
    try {
      await openUrl(BRIDGE_PLUGIN_REPO_URL);
    } catch (error) {
      pushToast(
        t('bridge.toast.openPluginRepoFailed', {
          message: getErrorMessage(error),
        }),
        { variant: 'error' }
      );
    }
  };

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.blenderBridge')}</h3>

      {isTauriRuntime() ? (
        <div className="settings-section">
          <label className="settings-label">{t('bridge.port')}</label>
          <div className="settings-row bridge-settings-input-row">
            <input
              className="settings-number-input bridge-settings-port-input"
              type="number"
              aria-label={t('bridge.port')}
              min={MIN_PORT}
              max={MAX_PORT}
              value={portInput}
              onChange={(event) => setPortInput(event.target.value)}
              onBlur={() => {
                void commitPort();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  void commitPort();
                }
              }}
            />
          </div>
        </div>
      ) : (
        <div className="settings-section">
          <label className="settings-label">{t('bridge.websocketUrl')}</label>
          <div className="settings-row bridge-settings-input-row">
            <input
              className="settings-number-input bridge-settings-port-input"
              type="text"
              aria-label={t('bridge.websocketUrl')}
              value={bridge.websocketUrl}
              onChange={(event) => {
                const websocketUrl = event.target.value;
                setBridge({ websocketUrl });
                syncWebSocketRuntime(websocketUrl, enableConnection);
              }}
              onBlur={() => {
                syncWebSocketRuntime(bridge.websocketUrl, enableConnection);
              }}
            />
          </div>
        </div>
      )}

      <div className="settings-section">
        <label className="settings-label">{t('bridge.enableConnection')}</label>
        <div className="settings-row">
          <span className="settings-description">{t('bridge.enableConnection')}</span>
          <label className="toggle-switch" title={t('bridge.enableConnection')}>
            <input
              type="checkbox"
              aria-label={t('bridge.enableConnection')}
              checked={enableConnection}
              disabled={isMutating}
              onChange={(event) => {
                void handleEnableChange(event.target.checked);
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('bridge.status.label')}</label>
        <div className="bridge-settings-runtime">
          <div className="bridge-settings-runtime-row">
            <span>{t('bridge.status.label')}</span>
            <span className={`bridge-settings-status-pill ${statusToneClass}`}>
              {t(statusLabelKey)}
            </span>
          </div>
          <div className="bridge-settings-runtime-row">
            <span>{t('bridge.transport.label')}</span>
            <span className="bridge-settings-meta-value">{transportLabel}</span>
          </div>
          {status?.lastError?.message ? (
            <p className="bridge-settings-error-message">{status.lastError.message}</p>
          ) : null}
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('bridge.plugin.title')}</label>
        <div className="settings-row settings-external-link-row">
          <span className="settings-description">{t('bridge.plugin.description')}</span>
        </div>
        <button
          type="button"
          className="settings-btn settings-external-link-button"
          onClick={() => {
            void handleOpenPluginRepository();
          }}
        >
          {t('bridge.plugin.linkLabel')}
        </button>
      </div>
    </div>
  );
}
