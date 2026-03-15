import { invoke } from '@/platform/adapter';
import type { BridgeSettings } from './stores/settings';
import type { BackgroundPreset } from './components/NewFilePanel';
import type { BridgeTransport } from '@/bridge/types';

type BridgeLogMode = 'off' | 'summary' | 'verbose';

export interface BridgeFrameReadyEventPayload {
  frameId: number;
  width: number;
  height: number;
  timestampMs: number;
  transport: Exclude<BridgeTransport, 'websocket'>;
  rustRecvTimestampMs: number;
  rustDecodeDoneTimestampMs: number;
  rustStoreDoneTimestampMs: number;
  rustAckTimestampMs: number;
  rustEmitTimestampMs: number;
}

export interface BridgeCachedFrameInfo {
  frameId: number;
  width: number;
  height: number;
  timestampMs: number;
  cachedWidth: number;
  cachedHeight: number;
  transport: Exclude<BridgeTransport, 'websocket'>;
  rustRecvTimestampMs: number;
  rustDecodeDoneTimestampMs: number;
  rustStoreDoneTimestampMs: number;
  rustAckTimestampMs: number;
  rustEmitTimestampMs: number;
  rustCacheFetchMs: number;
  rustCacheResizeMs: number;
  rustCacheStoreMs: number;
  rustCacheTotalMs: number;
}

export interface BridgePerfSample {
  eventFrameId: number;
  frameId: number;
  frameMatched: boolean;
  transport: BridgeTransport;
  blenderToRustMs: number | null;
  rustDecodeMs: number | null;
  rustStoreMs: number | null;
  rustAckMs: number | null;
  rustEmitGapMs: number | null;
  rustToFrontendEventMs: number | null;
  frontendAfterEmitMs: number | null;
  frontendQueueWaitMs: number;
  frontendInvokeMs: number;
  invokeRustFetchMs: number | null;
  invokeRustResizeMs: number | null;
  invokeRustStoreMs: number | null;
  invokeRustTotalMs: number | null;
  invokeIpcOverheadMs: number | null;
  frontendLoadMs: number;
  frontendApplyMs: number;
  endToEndMs: number | null;
}

function parseBridgeLogMode(raw: unknown): BridgeLogMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'summary' || normalized === 'verbose') {
    return normalized;
  }
  return null;
}

function resolveBridgeLogMode(): BridgeLogMode {
  if (!import.meta.env.DEV || import.meta.env.MODE === 'test') return 'off';
  if (typeof window === 'undefined') return 'off';

  const globalMode = parseBridgeLogMode(window.__SUTU_BRIDGE_LOG_MODE);
  if (globalMode) return globalMode;

  try {
    const persisted = parseBridgeLogMode(window.localStorage.getItem('sutu.bridge.logMode'));
    if (persisted) return persisted;
  } catch {
    // ignore storage read errors
  }
  return 'off';
}

const BRIDGE_LOG_MODE = resolveBridgeLogMode();
const BRIDGE_TRACE_ENABLED = BRIDGE_LOG_MODE === 'verbose';
export const BRIDGE_PERF_FRAME_LOG_ENABLED = BRIDGE_LOG_MODE === 'verbose';
export const BRIDGE_PERF_SUMMARY_LOG_ENABLED =
  BRIDGE_LOG_MODE === 'summary' || BRIDGE_LOG_MODE === 'verbose';
export const BRIDGE_LOAD_BREAKDOWN_ENABLED = BRIDGE_LOG_MODE === 'verbose';
export const BRIDGE_PERF_WINDOW_MS = 5000;
export const BRIDGE_PERF_MIN_SAMPLES_FOR_P95 = 5;

export function bridgeTrace(message: string, payload?: unknown): void {
  if (!BRIDGE_TRACE_ENABLED) return;
  if (payload === undefined) {
    console.info(`[BridgeTrace] ${message}`);
    return;
  }
  console.info(`[BridgeTrace] ${message}`, payload);
}

export function clampDurationMs(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < 0 || value > 120_000) return null;
  return value;
}

export function formatDurationMs(value: number | null): string {
  if (value === null) return 'n/a';
  return `${value.toFixed(2)}ms`;
}

export async function syncBridgeRuntimeConfig(settings: BridgeSettings): Promise<void> {
  const config = {
    port: settings.port,
    enableConnection: settings.enableConnection,
  };
  await invoke('bridge_set_config', { config });
  bridgeTrace('startup bridge config synced', config);
}

export function resolveBridgeFramePlacement(
  frameWidth: number,
  frameHeight: number,
  docWidth: number,
  docHeight: number
): {
  drawWidth: number;
  drawHeight: number;
  offsetX: number;
  offsetY: number;
} | null {
  if (frameWidth <= 0 || frameHeight <= 0 || docWidth <= 0 || docHeight <= 0) {
    return null;
  }
  const scale = Math.min(docWidth / frameWidth, docHeight / frameHeight);
  if (!Number.isFinite(scale) || scale <= 0) {
    return null;
  }
  const drawWidth = Math.max(1, Math.round(frameWidth * scale));
  const drawHeight = Math.max(1, Math.round(frameHeight * scale));
  return {
    drawWidth,
    drawHeight,
    offsetX: Math.round((docWidth - drawWidth) / 2),
    offsetY: Math.round((docHeight - drawHeight) / 2),
  };
}

export async function syncBridgeStreamTargetSize(
  targetWidth: number | null,
  targetHeight: number | null
): Promise<void> {
  await invoke('bridge_set_stream_target_size', {
    targetWidth,
    targetHeight,
  });
  bridgeTrace('stream target size synced', { targetWidth, targetHeight });
}

export const waitForTauri = async (maxRetries = 50, interval = 100): Promise<boolean> => {
  for (let i = 0; i < maxRetries; i++) {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
};

export function resolveBackgroundFillColor(
  preset: BackgroundPreset,
  currentToolBackground: string
): string | undefined {
  switch (preset) {
    case 'white':
      return '#ffffff';
    case 'black':
      return '#000000';
    case 'current-bg':
      return currentToolBackground;
    case 'transparent':
      return undefined;
  }
}
