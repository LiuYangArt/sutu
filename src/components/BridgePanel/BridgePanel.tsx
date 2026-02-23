import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { useI18n } from '@/i18n';
import { useSettingsStore, type BridgeLinkMode } from '@/stores/settings';
import { useToastStore } from '@/stores/toast';
import './BridgePanel.css';

const MIN_PORT = 1024;
const MAX_PORT = 65535;

type BridgeRuntimeState = 'disabled' | 'listening' | 'handshaking' | 'streaming' | 'recovering';
type BridgeTransport = 'shm' | 'tcp_lz4';

interface BridgeRuntimeErrorInfo {
  code: string;
  message: string;
}

interface BridgeRuntimeStatus {
  state: BridgeRuntimeState;
  enabled: boolean;
  mode: BridgeLinkMode;
  port: number;
  transport: BridgeTransport | null;
  degraded: boolean;
  sessionId: number | null;
  inflightFrames: number;
  maxInflightFrames: number;
  lastError: BridgeRuntimeErrorInfo | null;
}

interface BridgePanelProps {
  isOpen: boolean;
  onClose: () => void;
}

interface BridgeConfigPayload {
  linkMode: BridgeLinkMode;
  port: number;
  enableConnection: boolean;
}

function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed)) return null;
  if (parsed < MIN_PORT || parsed > MAX_PORT) return null;
  return parsed;
}

function isBridgeLinkMode(value: string): value is BridgeLinkMode {
  return value === 'auto' || value === 'manual';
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

export function BridgePanel({ isOpen, onClose }: BridgePanelProps): JSX.Element | null {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const bridge = useSettingsStore((s) => s.bridge);
  const setBridge = useSettingsStore((s) => s.setBridge);

  const [linkMode, setLinkMode] = useState<BridgeLinkMode>('manual');
  const [portInput, setPortInput] = useState('30121');
  const [enableConnection, setEnableConnection] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [status, setStatus] = useState<BridgeRuntimeStatus | null>(null);

  const statusLabelKey = useMemo(() => normalizeStatusLabelKey(status), [status]);
  const statusToneClass = useMemo(() => {
    if (statusLabelKey === 'bridge.status.error') return 'bridge-status-pill--error';
    if (statusLabelKey === 'bridge.status.degraded') return 'bridge-status-pill--degraded';
    if (statusLabelKey === 'bridge.status.connected') return 'bridge-status-pill--connected';
    return 'bridge-status-pill--idle';
  }, [statusLabelKey]);

  const transportLabel = useMemo(() => {
    if (!status?.transport) return '-';
    return status.transport === 'shm' ? t('bridge.transport.shm') : t('bridge.transport.tcpLz4');
  }, [status, t]);

  useEffect(() => {
    if (!isOpen) return;
    setLinkMode(bridge.linkMode);
    setPortInput(String(bridge.port));
    setEnableConnection(bridge.enableConnection);
    const loadStatus = async () => {
      try {
        const nextStatus = await invoke<BridgeRuntimeStatus>('bridge_get_status');
        setStatus(nextStatus);
      } catch {
        // Keep stale status on open failures.
      }
    };
    void loadStatus();
  }, [isOpen, bridge.linkMode, bridge.port, bridge.enableConnection]);

  async function applyConfig(nextConfig: BridgeConfigPayload): Promise<void> {
    setBridge(nextConfig);
    try {
      const nextStatus = await invoke<BridgeRuntimeStatus>('bridge_set_config', {
        config: nextConfig,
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

  const handleModeChange = async (value: string) => {
    if (!isBridgeLinkMode(value)) return;
    const nextPort = parsePort(portInput) ?? bridge.port;
    setLinkMode(value);
    await applyConfig({
      linkMode: value,
      port: nextPort,
      enableConnection,
    });
  };

  const commitPort = async () => {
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
      linkMode,
      port: parsed,
      enableConnection,
    });
  };

  const handleEnableChange = async (checked: boolean) => {
    setIsMutating(true);
    setEnableConnection(checked);
    const nextConfig: BridgeConfigPayload = {
      linkMode,
      port: parsePort(portInput) ?? bridge.port,
      enableConnection: checked,
    };

    setBridge(nextConfig);
    try {
      await invoke<BridgeRuntimeStatus>('bridge_set_config', { config: nextConfig });
      const command = checked ? 'bridge_enable_connection' : 'bridge_disable_connection';
      const nextStatus = await invoke<BridgeRuntimeStatus>(command);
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

  if (!isOpen) return null;

  return (
    <div className="bridge-overlay">
      <div className="bridge-panel mica-panel" onClick={(event) => event.stopPropagation()}>
        <div className="mica-panel-header bridge-header">
          <h2>{t('bridge.title')}</h2>
          <button className="bridge-close-btn" onClick={onClose} title={t('common.close')}>
            <X size={18} />
          </button>
        </div>

        <div className="bridge-body">
          <div className="bridge-field">
            <label>{t('bridge.linkMode')}</label>
            <select
              aria-label={t('bridge.linkMode')}
              className="bridge-select"
              value={linkMode}
              onChange={(event) => {
                void handleModeChange(event.target.value);
              }}
            >
              <option value="manual">{t('bridge.mode.manual')}</option>
              <option value="auto">{t('bridge.mode.auto')}</option>
            </select>
          </div>

          <div className="bridge-field">
            <label>{t('bridge.port')}</label>
            <input
              className="bridge-port-input"
              type="number"
              aria-label={t('bridge.port')}
              min={MIN_PORT}
              max={MAX_PORT}
              value={portInput}
              onChange={(event) => setPortInput(event.target.value)}
              onBlur={() => {
                void commitPort();
              }}
            />
          </div>

          <div className="bridge-field bridge-field-toggle">
            <label>{t('bridge.enableConnection')}</label>
            <label className="bridge-toggle" title={t('bridge.enableConnection')}>
              <input
                type="checkbox"
                aria-label={t('bridge.enableConnection')}
                checked={enableConnection}
                disabled={isMutating}
                onChange={(event) => {
                  void handleEnableChange(event.target.checked);
                }}
              />
              <span className="bridge-toggle-slider" />
            </label>
          </div>

          <div className="bridge-status-row">
            <span className="bridge-status-label">{t('bridge.status.label')}</span>
            <span className={`bridge-status-pill ${statusToneClass}`}>{t(statusLabelKey)}</span>
          </div>

          <div className="bridge-meta-row">
            <span>{t('bridge.transport.label')}</span>
            <span className="bridge-meta-value">{transportLabel}</span>
          </div>

          {status?.lastError?.message ? (
            <p className="bridge-error-message">{status.lastError.message}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
