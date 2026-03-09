import { useEffect, useState, useRef, useCallback, lazy, Suspense } from 'react';
import { getCurrentWindow, invoke, isTauriRuntime, listen } from '@/platform/adapter';
import { Canvas } from './components/Canvas';
import { Toolbar } from './components/Toolbar';
import { PatternLibraryPanel } from './components/PatternLibrary';
import { BrushLibraryPanel } from './components/BrushLibrary';
import { CanvasSizePanel } from './components/CanvasSizePanel';
import { QuickExportPanel } from './components/QuickExportPanel';
import { NewFilePanel, type BackgroundPreset } from './components/NewFilePanel';
import { ConfirmUnsavedChangesDialog } from './components/ConfirmUnsavedChangesDialog';
import { GradientEditorModal } from './components/GradientEditor/GradientEditorModal';
import { CommandPalette } from './components/CommandPalette';
import { useDocumentStore, type ResizeCanvasOptions } from './stores/document';
import { useSelectionStore } from './stores/selection';
import { useTabletStore } from './stores/tablet';
import { useToolStore } from './stores/tool';
import { useSettingsStore, initializeSettings, type BridgeSettings } from './stores/settings';
import {
  getLastWebDraftSaveAtMs,
  getWebDraftAutosaveMinIntervalMs,
  resolveWebDraftAutosaveDelayMs,
  useFileStore,
} from './stores/file';
import { attachShortcutRuntime, isShortcutEventConsumed } from './commands/runtime';
import { restoreStartupBrushPresetSelection } from './stores/startupBrushPreset';
import { LeftToolbar, RightPanel } from './components/SidePanel';
import { PanelLayer } from './components/UI/PanelLayer';
import { ToastLayer } from './components/UI/ToastLayer';
import { usePanelStore } from './stores/panel';
import { useHistoryStore } from './stores/history';
import { useViewportStore } from './stores/viewport';
import { initializeGradientStore } from './stores/gradient';
import { initializeShortcuts, useShortcutStore } from './shortcuts/store';
import { APP_DISPLAY_NAME } from './constants/appMeta';
import { useI18n } from './i18n';
import { initializeLocaleFromSettings } from './i18n/startup';
import { getWebSocketBridgeRuntime } from '@/bridge/websocketBridgeRuntime';
import type { BridgeTransport, WebSocketBridgeFrame } from '@/bridge/types';

// Lazy load DebugPanel (only used in dev mode)
const DebugPanel = lazy(() => import('./components/DebugPanel'));

// Extend Window interface for global functions
declare global {
  interface Window {
    __openPatternLibrary?: () => void;
    __togglePatternLibrary?: () => void;
    __openBrushLibrary?: () => void;
    __toggleBrushLibrary?: () => void;
    __toggleDebugPanel?: () => void;
    __openCanvasSizePanel?: () => void;
    __openQuickExportPanel?: () => void;
    __requestNewFile?: () => void;
    __requestAppExit?: () => void;
    __canvasFillLayer?: (color: string) => void;
    __canvasClearSelection?: () => void;
    __canvasRemoveLayer?: (id: string) => void;
    __canvasRemoveLayers?: (ids: string[]) => void;
    __canvasResize?: (options: ResizeCanvasOptions) => void;
    __loadLayerImages?: (
      layersData: Array<{
        id: string;
        imageData?: string;
        pngBytes?: Uint8Array | number[] | ArrayBuffer;
        offsetX?: number;
        offsetY?: number;
        drawWidth?: number;
        drawHeight?: number;
        skipThumbnail?: boolean;
        traceBridgePerf?: boolean;
      }>,
      benchmarkSessionId?: string
    ) => Promise<void>;
    __SUTU_BRIDGE_LOG_MODE?: 'off' | 'summary' | 'verbose';
  }
}

const isTauri = isTauriRuntime;

type ExitWindowHandle = {
  hide: () => Promise<void>;
  show: () => Promise<void>;
  destroy: () => Promise<void>;
};

interface BridgeFrameReadyEventPayload {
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

interface BridgeCachedFrameInfo {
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

interface QueuedBridgeFrameEvent {
  source: 'desktop' | 'websocket';
  payload: BridgeFrameReadyEventPayload | WebSocketBridgeFrame;
  frontendEventEpochMs: number;
  frontendEventPerfMs: number;
}

interface BridgePerfSample {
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

type BridgeLogMode = 'off' | 'summary' | 'verbose';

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
const BRIDGE_PERF_FRAME_LOG_ENABLED = BRIDGE_LOG_MODE === 'verbose';
const BRIDGE_PERF_SUMMARY_LOG_ENABLED =
  BRIDGE_LOG_MODE === 'summary' || BRIDGE_LOG_MODE === 'verbose';
const BRIDGE_LOAD_BREAKDOWN_ENABLED = BRIDGE_LOG_MODE === 'verbose';
const BRIDGE_PERF_WINDOW_MS = 5000;
const BRIDGE_PERF_MIN_SAMPLES_FOR_P95 = 5;

function bridgeTrace(message: string, payload?: unknown): void {
  if (!BRIDGE_TRACE_ENABLED) return;
  if (payload === undefined) {
    // eslint-disable-next-line no-console
    console.info(`[BridgeTrace] ${message}`);
    return;
  }
  // eslint-disable-next-line no-console
  console.info(`[BridgeTrace] ${message}`, payload);
}

function clampDurationMs(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < 0 || value > 120_000) return null;
  return value;
}

function formatDurationMs(value: number | null): string {
  if (value === null) return 'n/a';
  return `${value.toFixed(2)}ms`;
}

async function syncBridgeRuntimeConfig(settings: BridgeSettings): Promise<void> {
  const config = {
    port: settings.port,
    enableConnection: settings.enableConnection,
  };
  await invoke('bridge_set_config', { config });
  bridgeTrace('startup bridge config synced', config);
}

function resolveBridgeFramePlacement(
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

async function syncBridgeStreamTargetSize(
  targetWidth: number | null,
  targetHeight: number | null
): Promise<void> {
  await invoke('bridge_set_stream_target_size', {
    targetWidth,
    targetHeight,
  });
  bridgeTrace('stream target size synced', { targetWidth, targetHeight });
}

// Wait for Tauri IPC to be ready
const waitForTauri = async (maxRetries = 50, interval = 100): Promise<boolean> => {
  for (let i = 0; i < maxRetries; i++) {
    if (isTauri()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
};

function resolveBackgroundFillColor(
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

function App() {
  const { t, currentLocale } = useI18n();
  const [isReady, setIsReady] = useState(false);
  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [showPatternLibrary, setShowPatternLibrary] = useState(false);
  const [showBrushLibrary, setShowBrushLibrary] = useState(false);
  const [showCanvasSizePanel, setShowCanvasSizePanel] = useState(false);
  const [showQuickExportPanel, setShowQuickExportPanel] = useState(false);
  const [showNewFilePanel, setShowNewFilePanel] = useState(false);
  const [showUnsavedChangesDialog, setShowUnsavedChangesDialog] = useState(false);
  const settingsLoaded = useSettingsStore((s) => s.isLoaded);
  const bridgeSettings = useSettingsStore((s) => s.bridge);
  const isDocumentDirty = useDocumentStore((s) => s.isDirty);
  const autosaveIntervalMinutes = useSettingsStore((s) => s.general.autosaveIntervalMinutes);
  const enableContinuousWebDraftAutosave = useSettingsStore(
    (s) => s.general.enableContinuousWebDraftAutosave
  );
  const webDraftAutosaveIntervalSeconds = useSettingsStore(
    (s) => s.general.webDraftAutosaveIntervalSeconds
  );
  const setNewFileLastUsed = useSettingsStore((s) => s.setNewFileLastUsed);
  const initDocument = useDocumentStore((s) => s.initDocument);
  const docDefaults = useDocumentStore((s) => ({
    width: s.width,
    height: s.height,
  }));
  const tabletInitializedRef = useRef(false);
  const startupRestoreTriggeredRef = useRef(false);
  const appExitInProgressRef = useRef(false);
  const bridgeLayerIdRef = useRef<string | null>(null);
  const bridgeFrameQueueRef = useRef<QueuedBridgeFrameEvent[]>([]);
  const bridgeFrameProcessingRef = useRef(false);
  const bridgePerfWindowStartMsRef = useRef<number>(Date.now());
  const bridgePerfSamplesRef = useRef<BridgePerfSample[]>([]);
  const lastBridgeTargetRef = useRef<{ width: number | null; height: number | null } | null>(null);

  // Get tablet store actions (stable references)
  const initTablet = useTabletStore((s) => s.init);
  const startTablet = useTabletStore((s) => s.start);
  const cleanupTablet = useTabletStore((s) => s.cleanup);

  // Toggle debug panel with Shift+Ctrl+D
  const handleDebugShortcut = useCallback((e: KeyboardEvent) => {
    if (isShortcutEventConsumed(e)) return;
    const shortcutState = useShortcutStore.getState();
    if (shortcutState.initialized) return;
    if (e.shiftKey && e.ctrlKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      setShowDebugPanel((prev) => !prev);
    }
  }, []);

  // Drawing shortcuts: D (reset colors), X (swap colors), I (eyedropper), Alt+Backspace (fill), F5 (brush panel), Ctrl+F5 (brush library), Ctrl+Alt+Shift+U (settings)
  // File shortcuts: Ctrl+S (save), Ctrl+Shift+S (save as), Ctrl+O (open), Ctrl+Shift+E (quick export)
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const settingsPanelOpen = usePanelStore((s) => s.panels['settings-panel']?.isOpen ?? false);
  const isSettingsOpen = useSettingsStore((s) => s.isOpen);
  const syncSettingsPanelOpen = useSettingsStore((s) => s.syncSettingsPanelOpen);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const fileSave = useFileStore((s) => s.save);
  const fileOpen = useFileStore((s) => s.open);
  const runAutoSaveTick = useFileStore((s) => s.runAutoSaveTick);
  const flushWebDraftNow = useFileStore((s) => s.flushWebDraftNow);
  const webDraftStrokeActive = useFileStore((s) => s.webDraftStrokeActive);
  const restoreOnStartup = useFileStore((s) => s.restoreOnStartup);
  const webDraftDirtySinceRef = useRef<number | null>(null);
  const handleDrawingShortcuts = useCallback(
    (e: KeyboardEvent) => {
      if (isShortcutEventConsumed(e)) return;
      const shortcutState = useShortcutStore.getState();
      if (shortcutState.initialized) return;
      // Ctrl+N: New
      if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        window.__requestNewFile?.();
        return;
      }

      // Ctrl+S: Save / Ctrl+Shift+S: Save As
      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        fileSave(e.shiftKey); // shiftKey = saveAs
        return;
      }

      // Ctrl+O: Open
      if (e.ctrlKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        fileOpen();
        return;
      }

      // Ctrl+Shift+E: Open quick export panel
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        setShowQuickExportPanel(true);
        return;
      }

      // Ctrl+Alt+Shift+U: Toggle settings panel
      if (e.ctrlKey && e.altKey && e.shiftKey && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        if (isSettingsOpen) {
          closeSettings();
        } else {
          openSettings();
        }
        return;
      }

      // Ctrl+F5: Toggle brush library panel (allow even in input fields)
      if (e.ctrlKey && e.key === 'F5') {
        e.preventDefault();
        setShowBrushLibrary((prev) => !prev);
        return;
      }

      // F5: Toggle brush panel (allow even in input fields)
      if (e.key === 'F5') {
        e.preventDefault();
        togglePanel('brush-panel');
        return;
      }

      // F6: Toggle pattern library panel
      if (e.key === 'F6') {
        e.preventDefault();
        setShowPatternLibrary((prev) => !prev);
        return;
      }

      // Skip other shortcuts if focus is on input elements
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      const key = e.key.toLowerCase();

      // D: Reset colors to default (black foreground, white background)
      if (key === 'd' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().resetColors();
        return;
      }

      // X: Swap foreground and background colors
      if (key === 'x' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().swapColors();
        return;
      }

      // I: Switch to eyedropper tool
      if (key === 'i' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().setTool('eyedropper');
        return;
      }

      // Alt+Backspace: Fill active layer with foreground color
      if (e.key === 'Backspace' && e.altKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        const brushColor = useToolStore.getState().brushColor;
        window.__canvasFillLayer?.(brushColor);
        return;
      }

      // Delete: clear selection or remove active layer
      if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();

        const { hasSelection } = useSelectionStore.getState();
        if (hasSelection) {
          window.__canvasClearSelection?.();
          return;
        }

        const { activeLayerId, layers, selectedLayerIds } = useDocumentStore.getState();
        if (selectedLayerIds.length > 1) {
          window.__canvasRemoveLayers?.(selectedLayerIds);
          return;
        }
        if (!activeLayerId) return;

        const activeLayer = layers.find((l) => l.id === activeLayerId);

        // Prevent deleting background layer
        if (activeLayer && !activeLayer.isBackground) {
          window.__canvasRemoveLayer?.(activeLayerId);
        }
        return;
      }
    },
    [
      togglePanel,
      isSettingsOpen,
      openSettings,
      closeSettings,
      fileSave,
      fileOpen,
      setShowPatternLibrary,
    ]
  );

  useEffect(() => {
    return attachShortcutRuntime();
  }, []);

  // Expose global function to open Pattern Library
  useEffect(() => {
    window.__openPatternLibrary = () => setShowPatternLibrary(true);
    window.__togglePatternLibrary = () => setShowPatternLibrary((prev) => !prev);
    return () => {
      delete window.__openPatternLibrary;
      delete window.__togglePatternLibrary;
    };
  }, [setShowPatternLibrary]);

  useEffect(() => {
    window.__openBrushLibrary = () => setShowBrushLibrary(true);
    window.__toggleBrushLibrary = () => setShowBrushLibrary((prev) => !prev);
    return () => {
      delete window.__openBrushLibrary;
      delete window.__toggleBrushLibrary;
    };
  }, [setShowBrushLibrary]);

  useEffect(() => {
    window.__toggleDebugPanel = () => setShowDebugPanel((prev) => !prev);
    return () => {
      delete window.__toggleDebugPanel;
    };
  }, []);

  useEffect(() => {
    window.__openCanvasSizePanel = () => setShowCanvasSizePanel(true);
    return () => {
      delete window.__openCanvasSizePanel;
    };
  }, [setShowCanvasSizePanel]);

  useEffect(() => {
    window.__openQuickExportPanel = () => setShowQuickExportPanel(true);
    return () => {
      delete window.__openQuickExportPanel;
    };
  }, [setShowQuickExportPanel]);

  const ensureBridgeLayer = useCallback((): string | null => {
    const docState = useDocumentStore.getState();
    const cachedId = bridgeLayerIdRef.current;
    if (
      cachedId &&
      docState.layers.some((layer) => layer.id === cachedId && layer.type === 'raster')
    ) {
      bridgeTrace('reuse cached BlenderBridge layer', { layerId: cachedId });
      return cachedId;
    }

    const existingByName = docState.layers.find(
      (layer) => layer.type === 'raster' && layer.name === 'BlenderBridge'
    );
    if (existingByName) {
      bridgeLayerIdRef.current = existingByName.id;
      bridgeTrace('reuse existing BlenderBridge layer by name', { layerId: existingByName.id });
      return existingByName.id;
    }

    const previousSelection = {
      activeLayerId: docState.activeLayerId,
      selectedLayerIds: [...docState.selectedLayerIds],
      layerSelectionAnchorId: docState.layerSelectionAnchorId,
    };

    docState.addLayer({ name: 'BlenderBridge', type: 'raster' });
    const afterAdd = useDocumentStore.getState();
    const createdId = afterAdd.activeLayerId;
    if (!createdId) {
      bridgeTrace('failed to create BlenderBridge layer: activeLayerId is null');
      return null;
    }
    bridgeLayerIdRef.current = createdId;
    bridgeTrace('created BlenderBridge layer', { layerId: createdId });

    if (previousSelection.activeLayerId || previousSelection.selectedLayerIds.length > 0) {
      afterAdd.setLayerSelection(
        previousSelection.selectedLayerIds,
        previousSelection.activeLayerId,
        previousSelection.layerSelectionAnchorId
      );
    } else {
      afterAdd.clearLayerSelection();
    }

    return createdId;
  }, []);

  const recordBridgePerfSample = useCallback((sample: BridgePerfSample): void => {
    if (!BRIDGE_PERF_FRAME_LOG_ENABLED && !BRIDGE_PERF_SUMMARY_LOG_ENABLED) return;

    if (BRIDGE_PERF_FRAME_LOG_ENABLED) {
      // eslint-disable-next-line no-console
      console.info(
        `[BridgePerf] eventFrame=${sample.eventFrameId} frame=${sample.frameId} match=${sample.frameMatched ? 1 : 0} transport=${sample.transport} ` +
          `e2e=${formatDurationMs(sample.endToEndMs)} ` +
          `b2r=${formatDurationMs(sample.blenderToRustMs)} ` +
          `r_decode=${formatDurationMs(sample.rustDecodeMs)} ` +
          `r_store=${formatDurationMs(sample.rustStoreMs)} ` +
          `r_ack=${formatDurationMs(sample.rustAckMs)} ` +
          `r_emit=${formatDurationMs(sample.rustEmitGapMs)} ` +
          `r2f=${formatDurationMs(sample.rustToFrontendEventMs)} ` +
          `f_after_emit=${formatDurationMs(sample.frontendAfterEmitMs)} ` +
          `queue=${formatDurationMs(sample.frontendQueueWaitMs)} ` +
          `invoke=${formatDurationMs(sample.frontendInvokeMs)} ` +
          `invoke_r_fetch=${formatDurationMs(sample.invokeRustFetchMs)} ` +
          `invoke_r_resize=${formatDurationMs(sample.invokeRustResizeMs)} ` +
          `invoke_r_store=${formatDurationMs(sample.invokeRustStoreMs)} ` +
          `invoke_r_total=${formatDurationMs(sample.invokeRustTotalMs)} ` +
          `invoke_ipc=${formatDurationMs(sample.invokeIpcOverheadMs)} ` +
          `load=${formatDurationMs(sample.frontendLoadMs)} ` +
          `apply=${formatDurationMs(sample.frontendApplyMs)}`
      );
    }
    if (!BRIDGE_PERF_SUMMARY_LOG_ENABLED) return;

    bridgePerfSamplesRef.current.push(sample);
    const nowMs = Date.now();
    const elapsedMs = nowMs - bridgePerfWindowStartMsRef.current;
    if (elapsedMs < BRIDGE_PERF_WINDOW_MS) {
      return;
    }

    const samples = bridgePerfSamplesRef.current;
    bridgePerfSamplesRef.current = [];
    bridgePerfWindowStartMsRef.current = nowMs;
    if (samples.length <= 0) return;

    const includeP95 = samples.length >= BRIDGE_PERF_MIN_SAMPLES_FOR_P95;
    const summarize = (
      values: number[]
    ): { avg: number; p95: number | null; max: number } | null => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const avg = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
      const p95 = includeP95
        ? (sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ??
          sorted[sorted.length - 1] ??
          0)
        : null;
      const max = sorted[sorted.length - 1] ?? 0;
      return { avg, p95, max };
    };

    const metricText = (
      summary: { avg: number; p95: number | null; max: number } | null
    ): string => {
      if (!summary) return 'n/a';
      if (summary.p95 === null) {
        return `avg/max=${summary.avg.toFixed(2)}/${summary.max.toFixed(2)}ms`;
      }
      return `avg/p95/max=${summary.avg.toFixed(2)}/${summary.p95.toFixed(2)}/${summary.max.toFixed(2)}ms`;
    };

    const endToEnd = summarize(
      samples.flatMap((item) => (item.endToEndMs === null ? [] : [item.endToEndMs]))
    );
    const blenderToRust = summarize(
      samples.flatMap((item) => (item.blenderToRustMs === null ? [] : [item.blenderToRustMs]))
    );
    const rustDecode = summarize(
      samples.flatMap((item) => (item.rustDecodeMs === null ? [] : [item.rustDecodeMs]))
    );
    const rustStore = summarize(
      samples.flatMap((item) => (item.rustStoreMs === null ? [] : [item.rustStoreMs]))
    );
    const rustAck = summarize(
      samples.flatMap((item) => (item.rustAckMs === null ? [] : [item.rustAckMs]))
    );
    const rustEmitGap = summarize(
      samples.flatMap((item) => (item.rustEmitGapMs === null ? [] : [item.rustEmitGapMs]))
    );
    const rustToFrontend = summarize(
      samples.flatMap((item) =>
        item.rustToFrontendEventMs === null ? [] : [item.rustToFrontendEventMs]
      )
    );
    const frontendAfterEmit = summarize(
      samples.flatMap((item) =>
        item.frontendAfterEmitMs === null ? [] : [item.frontendAfterEmitMs]
      )
    );
    const queueWait = summarize(samples.map((item) => item.frontendQueueWaitMs));
    const invokeWait = summarize(samples.map((item) => item.frontendInvokeMs));
    const invokeRustFetch = summarize(
      samples.flatMap((item) => (item.invokeRustFetchMs === null ? [] : [item.invokeRustFetchMs]))
    );
    const invokeRustResize = summarize(
      samples.flatMap((item) => (item.invokeRustResizeMs === null ? [] : [item.invokeRustResizeMs]))
    );
    const invokeRustStore = summarize(
      samples.flatMap((item) => (item.invokeRustStoreMs === null ? [] : [item.invokeRustStoreMs]))
    );
    const invokeRustTotal = summarize(
      samples.flatMap((item) => (item.invokeRustTotalMs === null ? [] : [item.invokeRustTotalMs]))
    );
    const invokeIpc = summarize(
      samples.flatMap((item) =>
        item.invokeIpcOverheadMs === null ? [] : [item.invokeIpcOverheadMs]
      )
    );
    const loadWait = summarize(samples.map((item) => item.frontendLoadMs));
    const frontendApply = summarize(samples.map((item) => item.frontendApplyMs));
    const shmCount = samples.filter((item) => item.transport === 'shm').length;
    const tcpCount = samples.filter((item) => item.transport === 'tcp_lz4').length;
    const websocketCount = samples.filter((item) => item.transport === 'websocket').length;
    const mismatchCount = samples.filter((item) => !item.frameMatched).length;

    // eslint-disable-next-line no-console
    console.info(
      `[BridgePerfSummary] window=${(elapsedMs / 1000).toFixed(1)}s samples=${samples.length} ` +
        `transport(shm/tcp/ws)=${shmCount}/${tcpCount}/${websocketCount} frameMismatch=${mismatchCount} ` +
        `e2e(${metricText(endToEnd)}) ` +
        `b2r=${metricText(blenderToRust)} ` +
        `r_decode=${metricText(rustDecode)} ` +
        `r_store=${metricText(rustStore)} ` +
        `r_ack=${metricText(rustAck)} ` +
        `r_emit=${metricText(rustEmitGap)} ` +
        `r2f=${metricText(rustToFrontend)} ` +
        `f_after_emit=${metricText(frontendAfterEmit)} ` +
        `queue=${metricText(queueWait)} ` +
        `invoke=${metricText(invokeWait)} ` +
        `invoke_r_fetch=${metricText(invokeRustFetch)} ` +
        `invoke_r_resize=${metricText(invokeRustResize)} ` +
        `invoke_r_store=${metricText(invokeRustStore)} ` +
        `invoke_r_total=${metricText(invokeRustTotal)} ` +
        `invoke_ipc=${metricText(invokeIpc)} ` +
        `load=${metricText(loadWait)} ` +
        `apply=${metricText(frontendApply)}`
    );
  }, []);

  const applyBridgeFrameToLayer = useCallback(
    async (queuedEvent: QueuedBridgeFrameEvent): Promise<void> => {
      if (queuedEvent.source !== 'desktop') {
        const eventPayload = queuedEvent.payload as WebSocketBridgeFrame;
        const applyStartPerfMs = performance.now();
        const layerId = ensureBridgeLayer();
        if (!layerId) return;

        const docState = useDocumentStore.getState();
        const placement = resolveBridgeFramePlacement(
          eventPayload.width,
          eventPayload.height,
          docState.width,
          docState.height
        );
        if (!placement) return;

        const loader = window.__loadLayerImages;
        if (!loader) return;

        const loadStartPerfMs = performance.now();
        await loader([
          {
            id: layerId,
            pngBytes: eventPayload.pngBytes,
            offsetX: placement.offsetX,
            offsetY: placement.offsetY,
            drawWidth: placement.drawWidth,
            drawHeight: placement.drawHeight,
            skipThumbnail: true,
            traceBridgePerf: BRIDGE_LOAD_BREAKDOWN_ENABLED,
          },
        ]);
        const loadEndPerfMs = performance.now();
        const applyDonePerfMs = performance.now();
        const applyDoneEpochMs = Date.now();

        recordBridgePerfSample({
          eventFrameId: eventPayload.frameId,
          frameId: eventPayload.frameId,
          frameMatched: true,
          transport: 'websocket',
          blenderToRustMs: null,
          rustDecodeMs: null,
          rustStoreMs: null,
          rustAckMs: null,
          rustEmitGapMs: null,
          rustToFrontendEventMs: null,
          frontendAfterEmitMs: null,
          frontendQueueWaitMs: Math.max(0, applyStartPerfMs - queuedEvent.frontendEventPerfMs),
          frontendInvokeMs: 0,
          invokeRustFetchMs: null,
          invokeRustResizeMs: null,
          invokeRustStoreMs: null,
          invokeRustTotalMs: null,
          invokeIpcOverheadMs: null,
          frontendLoadMs: Math.max(0, loadEndPerfMs - loadStartPerfMs),
          frontendApplyMs: Math.max(0, applyDonePerfMs - applyStartPerfMs),
          endToEndMs: clampDurationMs(applyDoneEpochMs - eventPayload.timestampMs),
        });
        bridgeTrace('apply websocket frame done', { layerId, frameId: eventPayload.frameId });
        return;
      }

      const eventPayload = queuedEvent.payload as BridgeFrameReadyEventPayload;
      const applyStartPerfMs = performance.now();
      const applyStartEpochMs = Date.now();
      bridgeTrace('apply frame start', eventPayload);
      if (!isTauri()) {
        bridgeTrace('skip apply frame: tauri runtime unavailable');
        return;
      }
      const layerId = ensureBridgeLayer();
      if (!layerId) {
        bridgeTrace('skip apply frame: target layer unavailable');
        return;
      }

      const docState = useDocumentStore.getState();
      if (
        eventPayload.width <= 0 ||
        eventPayload.height <= 0 ||
        docState.width <= 0 ||
        docState.height <= 0
      ) {
        bridgeTrace('skip apply frame: invalid frame/doc dimensions', {
          frame: { width: eventPayload.width, height: eventPayload.height },
          doc: { width: docState.width, height: docState.height },
        });
        return;
      }

      const placement = resolveBridgeFramePlacement(
        eventPayload.width,
        eventPayload.height,
        docState.width,
        docState.height
      );
      if (!placement) {
        bridgeTrace('skip apply frame: invalid placement');
        return;
      }

      const invokeStartPerfMs = performance.now();
      const frameInfo = await invoke<BridgeCachedFrameInfo>('bridge_cache_latest_frame_for_layer', {
        layerId,
        preferredWidth: placement.drawWidth,
        preferredHeight: placement.drawHeight,
      });
      const invokeEndPerfMs = performance.now();
      bridgeTrace('cached latest frame for layer', { layerId, frameInfo });

      const loader = window.__loadLayerImages;
      if (!loader) {
        bridgeTrace('skip apply frame: __loadLayerImages is not ready');
        return;
      }

      bridgeTrace('apply frame draw params', {
        layerId,
        drawWidth: placement.drawWidth,
        drawHeight: placement.drawHeight,
        cachedWidth: frameInfo.cachedWidth,
        cachedHeight: frameInfo.cachedHeight,
        offsetX: placement.offsetX,
        offsetY: placement.offsetY,
        docWidth: docState.width,
        docHeight: docState.height,
      });

      const loadStartPerfMs = performance.now();
      await loader([
        {
          id: layerId,
          offsetX: placement.offsetX,
          offsetY: placement.offsetY,
          drawWidth: placement.drawWidth,
          drawHeight: placement.drawHeight,
          skipThumbnail: true,
          traceBridgePerf: BRIDGE_LOAD_BREAKDOWN_ENABLED,
        },
      ]);
      const loadEndPerfMs = performance.now();
      bridgeTrace('apply frame done', { layerId, frameId: frameInfo.frameId });

      const applyDonePerfMs = performance.now();
      const applyDoneEpochMs = Date.now();
      const frameMatched = frameInfo.frameId === eventPayload.frameId;
      const blenderToRustMs = clampDurationMs(
        frameInfo.rustRecvTimestampMs - frameInfo.timestampMs
      );
      const rustDecodeMs = clampDurationMs(
        frameInfo.rustDecodeDoneTimestampMs - frameInfo.rustRecvTimestampMs
      );
      const rustStoreMs = clampDurationMs(
        frameInfo.rustStoreDoneTimestampMs - frameInfo.rustDecodeDoneTimestampMs
      );
      const rustAckMs = clampDurationMs(
        frameInfo.rustAckTimestampMs - frameInfo.rustStoreDoneTimestampMs
      );
      const rustEmitGapMs = clampDurationMs(
        frameInfo.rustEmitTimestampMs - frameInfo.rustAckTimestampMs
      );
      const rustToFrontendEventMs = frameMatched
        ? clampDurationMs(queuedEvent.frontendEventEpochMs - eventPayload.rustEmitTimestampMs)
        : null;
      const frontendAfterEmitMs = clampDurationMs(
        applyStartEpochMs - frameInfo.rustEmitTimestampMs
      );
      const frontendQueueWaitMs = Math.max(0, applyStartPerfMs - queuedEvent.frontendEventPerfMs);
      const frontendInvokeMs = Math.max(0, invokeEndPerfMs - invokeStartPerfMs);
      const invokeRustFetchMs = clampDurationMs(frameInfo.rustCacheFetchMs);
      const invokeRustResizeMs = clampDurationMs(frameInfo.rustCacheResizeMs);
      const invokeRustStoreMs = clampDurationMs(frameInfo.rustCacheStoreMs);
      const invokeRustTotalMs = clampDurationMs(frameInfo.rustCacheTotalMs);
      const invokeIpcOverheadMs = clampDurationMs(frontendInvokeMs - frameInfo.rustCacheTotalMs);
      const frontendLoadMs = Math.max(0, loadEndPerfMs - loadStartPerfMs);
      const frontendApplyMs = Math.max(0, applyDonePerfMs - applyStartPerfMs);
      const endToEndMs = clampDurationMs(applyDoneEpochMs - frameInfo.timestampMs);

      recordBridgePerfSample({
        eventFrameId: eventPayload.frameId,
        frameId: frameInfo.frameId,
        frameMatched,
        transport: frameInfo.transport,
        blenderToRustMs,
        rustDecodeMs,
        rustStoreMs,
        rustAckMs,
        rustEmitGapMs,
        rustToFrontendEventMs,
        frontendAfterEmitMs,
        frontendQueueWaitMs,
        frontendInvokeMs,
        invokeRustFetchMs,
        invokeRustResizeMs,
        invokeRustStoreMs,
        invokeRustTotalMs,
        invokeIpcOverheadMs,
        frontendLoadMs,
        frontendApplyMs,
        endToEndMs,
      });
    },
    [ensureBridgeLayer, recordBridgePerfSample]
  );

  const syncBridgeStreamTargetSizeIfNeeded = useCallback(
    async (targetWidth: number | null, targetHeight: number | null): Promise<void> => {
      const previous = lastBridgeTargetRef.current;
      if (previous?.width === targetWidth && previous.height === targetHeight) return;
      lastBridgeTargetRef.current = { width: targetWidth, height: targetHeight };
      await syncBridgeStreamTargetSize(targetWidth, targetHeight);
    },
    []
  );

  const drainBridgeFrameQueue = useCallback(async (): Promise<void> => {
    if (bridgeFrameProcessingRef.current) return;
    bridgeFrameProcessingRef.current = true;
    try {
      while (bridgeFrameQueueRef.current.length > 0) {
        bridgeTrace('drain queue tick', { queueSize: bridgeFrameQueueRef.current.length });
        const latest = bridgeFrameQueueRef.current[bridgeFrameQueueRef.current.length - 1];
        bridgeFrameQueueRef.current.length = 0;
        if (!latest) break;
        try {
          await applyBridgeFrameToLayer(latest);
        } catch (error) {
          console.warn('[Bridge] Failed to apply frame to layer', error);
          bridgeTrace('apply frame failed', error);
        }
      }
    } finally {
      bridgeFrameProcessingRef.current = false;
    }
  }, [applyBridgeFrameToLayer]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const bridgeFrameQueue = bridgeFrameQueueRef.current;
    const runtime = getWebSocketBridgeRuntime();
    let unsubscribeFrames: (() => void) | null = null;

    const setupDesktopListener = async () => {
      try {
        const teardown = await listen<BridgeFrameReadyEventPayload>(
          'bridge-frame-ready',
          (event) => {
            if (disposed) return;
            bridgeTrace('received bridge-frame-ready event', event.payload);
            bridgeFrameQueue.push({
              source: 'desktop',
              payload: event.payload,
              frontendEventEpochMs: Date.now(),
              frontendEventPerfMs: performance.now(),
            });
            bridgeTrace('queued frame event', { queueSize: bridgeFrameQueue.length });
            void drainBridgeFrameQueue();
          }
        );
        if (disposed) {
          teardown();
          return;
        }
        unlisten = teardown;
        bridgeTrace('bridge-frame-ready listener registered');
      } catch (error) {
        console.warn('[Bridge] Failed to register frame listener', error);
        bridgeTrace('bridge-frame-ready listener register failed', error);
      }
    };

    if (isTauri()) {
      void setupDesktopListener();
    } else {
      const bridgeSettings = useSettingsStore.getState().bridge;
      runtime.configure({
        url: bridgeSettings.websocketUrl,
        enableConnection: bridgeSettings.enableConnection,
      });
      unsubscribeFrames = runtime.subscribeFrames((frame) => {
        if (disposed) return;
        bridgeFrameQueue.push({
          source: 'websocket',
          payload: frame,
          frontendEventEpochMs: Date.now(),
          frontendEventPerfMs: performance.now(),
        });
        void drainBridgeFrameQueue();
      });
    }
    return () => {
      disposed = true;
      bridgeFrameQueue.length = 0;
      if (unlisten) unlisten();
      if (unsubscribeFrames) unsubscribeFrames();
      bridgeTrace('bridge-frame-ready listener disposed');
    };
  }, [drainBridgeFrameQueue]);

  useEffect(() => {
    if (!settingsLoaded) return;
    if (isTauri()) return;
    getWebSocketBridgeRuntime().configure({
      url: bridgeSettings.websocketUrl,
      enableConnection: bridgeSettings.enableConnection,
    });
  }, [settingsLoaded, bridgeSettings.enableConnection, bridgeSettings.websocketUrl]);

  useEffect(() => {
    window.__requestNewFile = () => {
      const { isDirty } = useDocumentStore.getState();
      if (isDirty) {
        setShowUnsavedChangesDialog(true);
        setShowNewFilePanel(false);
      } else {
        setShowNewFilePanel(true);
        setShowUnsavedChangesDialog(false);
      }
    };
    return () => {
      delete window.__requestNewFile;
    };
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', handleDebugShortcut);
    window.addEventListener('keydown', handleDrawingShortcuts);
    return () => {
      window.removeEventListener('keydown', handleDebugShortcut);
      window.removeEventListener('keydown', handleDrawingShortcuts);
    };
  }, [handleDebugShortcut, handleDrawingShortcuts]);

  useEffect(() => {
    syncSettingsPanelOpen(settingsPanelOpen);
  }, [settingsPanelOpen, syncSettingsPanelOpen]);

  useEffect(() => {
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };

    window.addEventListener('contextmenu', handleContextMenu);
    return () => {
      window.removeEventListener('contextmenu', handleContextMenu);
    };
  }, []);

  // Get canvas ref for debug panel
  const getCanvasElement = useCallback((): HTMLCanvasElement | null => {
    return document.querySelector('canvas[data-testid="main-canvas"]');
  }, []);

  // Initialize tablet at App level (runs once)
  useEffect(() => {
    const initialize = async () => {
      // Initialize settings first (load from file, apply CSS variables)
      await initializeSettings();
      await initializeShortcuts();
      await initializeLocaleFromSettings();
      await initializeGradientStore();

      // Restore brush preset selection metadata from settings file.
      // Runtime brush params come from useToolStore persistence and should not be overridden here.
      await restoreStartupBrushPresetSelection();

      // Use ref to prevent double initialization in StrictMode
      if (tabletInitializedRef.current) return;
      tabletInitializedRef.current = true;

      // Wait for Tauri to be ready
      const tauriReady = await waitForTauri();
      if (!tauriReady) {
        console.warn('[App] Tauri not available, tablet features disabled');
        return;
      }

      try {
        if (isTauri()) {
          await syncBridgeRuntimeConfig(bridgeSettings);
          const docState = useDocumentStore.getState();
          await syncBridgeStreamTargetSizeIfNeeded(
            docState.width > 0 ? docState.width : null,
            docState.height > 0 ? docState.height : null
          );
        } else {
          getWebSocketBridgeRuntime().configure({
            url: bridgeSettings.websocketUrl,
            enableConnection: bridgeSettings.enableConnection,
          });
        }
      } catch (error) {
        console.warn('[Bridge] Failed to sync runtime config on startup', error);
      }

      // Use settings from store (now loaded from file)
      const tabletSettings = useSettingsStore.getState().tablet;
      await initTablet({
        backend: tabletSettings.backend,
        pollingRate: tabletSettings.pollingRate,
        pressureCurve: tabletSettings.pressureCurve,
        backpressureMode: tabletSettings.backpressureMode,
      });

      if (tabletSettings.autoStart) {
        await startTablet();
      }
    };

    initialize();

    // Cleanup only on actual unmount (App never unmounts in normal use)
    return () => {
      if (tabletInitializedRef.current) {
        cleanupTablet();
        tabletInitializedRef.current = false;
      }
    };
  }, [initTablet, startTablet, cleanupTablet, syncBridgeStreamTargetSizeIfNeeded]); // Run once on mount (deps are stable)

  useEffect(() => {
    // 初始化默认文档
    initDocument({
      width: 1920,
      height: 1080,
      dpi: 72,
    });
    setIsReady(true);
    useViewportStore.getState().requestFitOnNextLayoutIfNeeded(1920, 1080);
  }, [initDocument]);

  useEffect(() => {
    if (!isReady || !settingsLoaded || !isTauri()) return;

    const targetWidth = docDefaults.width > 0 ? docDefaults.width : null;
    const targetHeight = docDefaults.height > 0 ? docDefaults.height : null;
    void syncBridgeStreamTargetSizeIfNeeded(targetWidth, targetHeight).catch((error) => {
      console.warn('[Bridge] Failed to sync stream target size', error);
    });
  }, [
    isReady,
    settingsLoaded,
    docDefaults.width,
    docDefaults.height,
    syncBridgeStreamTargetSizeIfNeeded,
  ]);

  useEffect(() => {
    if (!isReady || !settingsLoaded || startupRestoreTriggeredRef.current) return;
    startupRestoreTriggeredRef.current = true;

    const restore = async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      await restoreOnStartup();
    };

    void restore();
  }, [isReady, settingsLoaded, restoreOnStartup]);

  useEffect(() => {
    if (!isReady || !settingsLoaded) return;
    if (!isTauri()) return;
    const intervalMs = Math.max(1, autosaveIntervalMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      void runAutoSaveTick();
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [isReady, settingsLoaded, autosaveIntervalMinutes, runAutoSaveTick]);

  useEffect(() => {
    if (isTauri()) {
      return;
    }
    if (!isDocumentDirty) {
      webDraftDirtySinceRef.current = null;
      return;
    }
    if (webDraftDirtySinceRef.current === null) {
      webDraftDirtySinceRef.current = Date.now();
    }
  }, [isDocumentDirty]);

  useEffect(() => {
    if (
      !isReady ||
      !settingsLoaded ||
      isTauri() ||
      !enableContinuousWebDraftAutosave ||
      !isDocumentDirty ||
      webDraftStrokeActive
    ) {
      return;
    }

    let timer: number | null = null;
    let cancelled = false;
    const scheduleAttempt = (overrideDelayMs?: number) => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      const minIntervalMs = getWebDraftAutosaveMinIntervalMs();
      const delayMs =
        overrideDelayMs ??
        resolveWebDraftAutosaveDelayMs({
          now: Date.now(),
          lastSaveAt: getLastWebDraftSaveAtMs(),
          dirtySinceAt: webDraftDirtySinceRef.current,
          minIntervalMs,
        });
      timer = window.setTimeout(() => {
        void (async () => {
          if (cancelled) return;
          const saved = await runAutoSaveTick('idle');
          if (cancelled || saved) return;
          if (
            isTauri() ||
            !useDocumentStore.getState().isDirty ||
            useFileStore.getState().webDraftStrokeActive ||
            !useSettingsStore.getState().general.enableContinuousWebDraftAutosave
          ) {
            return;
          }
          const currentMinIntervalMs = getWebDraftAutosaveMinIntervalMs();
          const remainingIntervalMs = Math.max(
            250,
            getLastWebDraftSaveAtMs() + currentMinIntervalMs - Date.now()
          );
          scheduleAttempt(remainingIntervalMs);
        })();
      }, delayMs);
    };
    scheduleAttempt();

    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [
    isReady,
    settingsLoaded,
    isDocumentDirty,
    enableContinuousWebDraftAutosave,
    webDraftAutosaveIntervalSeconds,
    webDraftStrokeActive,
    runAutoSaveTick,
  ]);

  const requestAppExit = useCallback(async (): Promise<boolean> => {
    if (appExitInProgressRef.current) {
      return false;
    }
    appExitInProgressRef.current = true;

    let tauriWindow: ExitWindowHandle | null = null;
    let windowHidden = false;

    if (isTauri()) {
      try {
        tauriWindow = getCurrentWindow();
        await tauriWindow.hide();
        windowHidden = true;
      } catch (error) {
        console.warn('[App] Failed to hide window before autosave', error);
      }
    }

    try {
      await runAutoSaveTick();
    } catch (error) {
      console.warn('[App] Autosave on close failed', error);
    }

    if (!tauriWindow) {
      appExitInProgressRef.current = false;
      return false;
    }

    try {
      await tauriWindow.destroy();
      return true;
    } catch (error) {
      appExitInProgressRef.current = false;
      if (windowHidden) {
        try {
          await tauriWindow.show();
        } catch (showError) {
          console.warn('[App] Failed to restore window after exit failure', showError);
        }
      }
      console.warn('[App] Failed to destroy window after autosave', error);
      return false;
    }
  }, [runAutoSaveTick]);

  useEffect(() => {
    window.__requestAppExit = () => {
      void requestAppExit();
    };
    return () => {
      delete window.__requestAppExit;
    };
  }, [requestAppExit]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      if (appExitInProgressRef.current) return;
      void flushWebDraftNow('beforeunload');
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [flushWebDraftNow]);

  useEffect(() => {
    if (isTauri()) {
      return;
    }

    const handlePageHide = () => {
      void flushWebDraftNow('pagehide');
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushWebDraftNow('visibilitychange');
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [flushWebDraftNow]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    const registerCloseGuard = async () => {
      const tauriReady = await waitForTauri();
      if (!tauriReady || disposed) return;
      try {
        if (disposed) return;
        const appWindow = getCurrentWindow();
        const teardown = await appWindow.onCloseRequested(async (event) => {
          if (appExitInProgressRef.current) return;
          event.preventDefault();
          await requestAppExit();
        });
        if (disposed) {
          teardown();
          return;
        }
        unlisten = teardown;
      } catch (error) {
        console.warn('[App] Failed to register close guard', error);
      }
    };

    void registerCloseGuard();
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [requestAppExit]);

  // Register floating panels.
  const registerPanel = usePanelStore((s) => s.registerPanel);
  const openPanel = usePanelStore((s) => s.openPanel);
  const closePanel = usePanelStore((s) => s.closePanel);

  useEffect(() => {
    // Brush and Gradient editors use FloatingPanel.
    registerPanel({
      id: 'brush-panel',
      title: t('app.panel.brushSettings'),
      defaultGeometry: { x: window.innerWidth - 300, y: 420, width: 280, height: 440 },
      defaultAlignment: { horizontal: 'right', vertical: 'top', offsetX: 320, offsetY: 80 },
      minWidth: 240,
      minHeight: 350,
      minimizable: false,
    });
    registerPanel({
      id: 'gradient-panel',
      title: t('app.panel.gradientEditor'),
      defaultGeometry: { x: window.innerWidth - 360, y: 120, width: 340, height: 460 },
      defaultAlignment: { horizontal: 'right', vertical: 'top', offsetX: 20, offsetY: 80 },
      minWidth: 300,
      minHeight: 360,
    });
    registerPanel({
      id: 'curves-panel',
      title: t('app.panel.curves'),
      defaultGeometry: { x: window.innerWidth - 520, y: 120, width: 380, height: 540 },
      defaultAlignment: { horizontal: 'right', vertical: 'top', offsetX: 380, offsetY: 80 },
      resizable: false,
      autoHeight: true,
    });
    registerPanel({
      id: 'history-panel',
      title: t('app.panel.history'),
      defaultGeometry: { x: window.innerWidth - 420, y: 120, width: 280, height: 420 },
      defaultAlignment: { horizontal: 'right', vertical: 'top', offsetX: 20, offsetY: 80 },
      minWidth: 240,
      minHeight: 280,
    });
    registerPanel({
      id: 'ai-generator-panel',
      title: t('app.panel.aiGenerator'),
      defaultGeometry: { x: window.innerWidth - 440, y: 120, width: 400, height: 700 },
      defaultAlignment: { horizontal: 'right', vertical: 'top', offsetX: 20, offsetY: 80 },
      minWidth: 340,
      minHeight: 420,
      minimizable: false,
    });
    registerPanel({
      id: 'settings-panel',
      title: t('settings.title'),
      defaultGeometry: {
        x: Math.max(40, Math.round(window.innerWidth / 2 - 500)),
        y: Math.max(40, Math.round(window.innerHeight / 2 - 330)),
        width: 1000,
        height: 660,
      },
      minWidth: 720,
      minHeight: 460,
      minimizable: false,
    });

    // Ensure panels are closed by default
    closePanel('brush-panel');
    closePanel('gradient-panel');
    closePanel('curves-panel');
    closePanel('history-panel');
    closePanel('ai-generator-panel');
    if (useSettingsStore.getState().isOpen) {
      openPanel('settings-panel');
    } else {
      closePanel('settings-panel');
    }
  }, [registerPanel, openPanel, closePanel, currentLocale, t]);

  if (!isReady) {
    return (
      <div className="loading">
        <span>{t('app.loading', { appName: APP_DISPLAY_NAME })}</span>
      </div>
    );
  }

  function handleCreateNewDocument(v: {
    width: number;
    height: number;
    backgroundPreset: BackgroundPreset;
    presetId: string | null;
    orientation: 'portrait' | 'landscape';
  }): void {
    const currentToolBackground = useToolStore.getState().backgroundColor;
    const fillColor = resolveBackgroundFillColor(v.backgroundPreset, currentToolBackground);

    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    useDocumentStore.getState().reset();
    useViewportStore.getState().resetZoom();

    useDocumentStore.getState().initDocument({
      width: v.width,
      height: v.height,
      dpi: 72,
      background: { preset: v.backgroundPreset, fillColor },
    });
    useViewportStore.getState().requestFitOnNextLayoutIfNeeded(v.width, v.height);

    setNewFileLastUsed({
      width: v.width,
      height: v.height,
      backgroundPreset: v.backgroundPreset,
      presetId: v.presetId,
      orientation: v.orientation,
    });

    setShowNewFilePanel(false);
  }

  return (
    <div className="app">
      <Toolbar />
      <main className="workspace">
        <Canvas />
      </main>
      {/* Fixed side panels */}
      <LeftToolbar />
      <RightPanel />
      {/* Floating panels */}
      <PanelLayer />
      <GradientEditorModal />
      <CommandPalette />
      {/* Toast notifications */}
      <ToastLayer />
      {/* Pattern Library Panel */}
      <PatternLibraryPanel
        isOpen={showPatternLibrary}
        onClose={() => setShowPatternLibrary(false)}
      />
      <BrushLibraryPanel isOpen={showBrushLibrary} onClose={() => setShowBrushLibrary(false)} />
      {/* Canvas Size Panel */}
      <CanvasSizePanel
        isOpen={showCanvasSizePanel}
        onClose={() => setShowCanvasSizePanel(false)}
        onApply={(options) => {
          useDocumentStore.getState().resizeCanvas(options);
          setShowCanvasSizePanel(false);
        }}
      />
      <QuickExportPanel
        isOpen={showQuickExportPanel}
        onClose={() => setShowQuickExportPanel(false)}
      />
      <ConfirmUnsavedChangesDialog
        isOpen={showUnsavedChangesDialog}
        onCancel={() => setShowUnsavedChangesDialog(false)}
        onDontSave={() => {
          setShowUnsavedChangesDialog(false);
          setShowNewFilePanel(true);
        }}
        onSave={async () => {
          const ok = await useFileStore.getState().save(false);
          if (!ok) return;
          setShowUnsavedChangesDialog(false);
          setShowNewFilePanel(true);
        }}
      />
      <NewFilePanel
        isOpen={showNewFilePanel}
        onClose={() => setShowNewFilePanel(false)}
        defaultValues={docDefaults}
        onCreate={handleCreateNewDocument}
      />
      {/* Debug Panel - dev mode only */}
      {showDebugPanel && (
        <Suspense fallback={null}>
          <DebugPanel canvas={getCanvasElement()} onClose={() => setShowDebugPanel(false)} />
        </Suspense>
      )}
    </div>
  );
}

export default App;
