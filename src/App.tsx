import { useEffect, useState, useRef, useCallback, lazy, Suspense } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Canvas } from './components/Canvas';
import { Toolbar } from './components/Toolbar';
import { PatternLibraryPanel } from './components/PatternLibrary';
import { BrushLibraryPanel } from './components/BrushLibrary';
import { CanvasSizePanel } from './components/CanvasSizePanel';
import { QuickExportPanel } from './components/QuickExportPanel';
import { BridgePanel } from './components/BridgePanel';
import { NewFilePanel, type BackgroundPreset } from './components/NewFilePanel';
import { ConfirmUnsavedChangesDialog } from './components/ConfirmUnsavedChangesDialog';
import { GradientEditorModal } from './components/GradientEditor/GradientEditorModal';
import { CommandPalette } from './components/CommandPalette';
import { useDocumentStore, type ResizeCanvasOptions } from './stores/document';
import { useSelectionStore } from './stores/selection';
import { useTabletStore } from './stores/tablet';
import { useToolStore } from './stores/tool';
import { useSettingsStore, initializeSettings, type BridgeSettings } from './stores/settings';
import { initializeI18n } from './stores/i18n';
import { useFileStore } from './stores/file';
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
    __openBridgePanel?: () => void;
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
        offsetX?: number;
        offsetY?: number;
        drawWidth?: number;
        drawHeight?: number;
      }>,
      benchmarkSessionId?: string
    ) => Promise<void>;
  }
}

// Check if running in Tauri environment
const isTauri = () => {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
};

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
}

interface BridgeCachedFrameInfo {
  frameId: number;
  width: number;
  height: number;
  timestampMs: number;
}

const BRIDGE_TRACE_ENABLED = import.meta.env.DEV && import.meta.env.MODE !== 'test';

function bridgeTrace(message: string, payload?: unknown): void {
  if (!BRIDGE_TRACE_ENABLED) return;
  if (payload === undefined) {
    console.info(`[BridgeTrace] ${message}`);
    return;
  }
  console.info(`[BridgeTrace] ${message}`, payload);
}

async function syncBridgeRuntimeConfig(settings: BridgeSettings): Promise<void> {
  const config = {
    linkMode: 'manual' as const,
    port: settings.port,
    enableConnection: settings.enableConnection,
  };
  await invoke('bridge_set_config', { config });
  bridgeTrace('startup bridge config synced', config);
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
  const [showBridgePanel, setShowBridgePanel] = useState(false);
  const [showNewFilePanel, setShowNewFilePanel] = useState(false);
  const [showUnsavedChangesDialog, setShowUnsavedChangesDialog] = useState(false);
  const settingsLoaded = useSettingsStore((s) => s.isLoaded);
  const autosaveIntervalMinutes = useSettingsStore((s) => s.general.autosaveIntervalMinutes);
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
  const bridgeFrameQueueRef = useRef<BridgeFrameReadyEventPayload[]>([]);
  const bridgeFrameProcessingRef = useRef(false);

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
  const restoreOnStartup = useFileStore((s) => s.restoreOnStartup);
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

  useEffect(() => {
    window.__openBridgePanel = () => setShowBridgePanel(true);
    return () => {
      delete window.__openBridgePanel;
    };
  }, [setShowBridgePanel]);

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

  const applyBridgeFrameToLayer = useCallback(
    async (eventPayload: BridgeFrameReadyEventPayload): Promise<void> => {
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

      const frameInfo = await invoke<BridgeCachedFrameInfo>('bridge_cache_latest_frame_for_layer', {
        layerId,
      });
      bridgeTrace('cached latest frame for layer', { layerId, frameInfo });

      const docState = useDocumentStore.getState();
      if (
        frameInfo.width <= 0 ||
        frameInfo.height <= 0 ||
        docState.width <= 0 ||
        docState.height <= 0
      ) {
        bridgeTrace('skip apply frame: invalid frame/doc dimensions', {
          frame: { width: frameInfo.width, height: frameInfo.height },
          doc: { width: docState.width, height: docState.height },
        });
        return;
      }

      const scale = Math.min(docState.width / frameInfo.width, docState.height / frameInfo.height);
      if (!Number.isFinite(scale) || scale <= 0) {
        bridgeTrace('skip apply frame: invalid scale', { scale });
        return;
      }

      const drawWidth = Math.max(1, Math.round(frameInfo.width * scale));
      const drawHeight = Math.max(1, Math.round(frameInfo.height * scale));
      const offsetX = Math.round((docState.width - drawWidth) / 2);
      const offsetY = Math.round((docState.height - drawHeight) / 2);

      const loader = window.__loadLayerImages;
      if (!loader) {
        bridgeTrace('skip apply frame: __loadLayerImages is not ready');
        return;
      }

      bridgeTrace('apply frame draw params', {
        layerId,
        drawWidth,
        drawHeight,
        offsetX,
        offsetY,
        docWidth: docState.width,
        docHeight: docState.height,
      });

      await loader([{ id: layerId, offsetX, offsetY, drawWidth, drawHeight }]);
      bridgeTrace('apply frame done', { layerId, frameId: frameInfo.frameId });
    },
    [ensureBridgeLayer]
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
    if (!isTauri()) return;

    let unlisten: (() => void) | null = null;
    let disposed = false;

    const setupListener = async () => {
      try {
        const teardown = await listen<BridgeFrameReadyEventPayload>(
          'bridge-frame-ready',
          (event) => {
            if (disposed) return;
            bridgeTrace('received bridge-frame-ready event', event.payload);
            bridgeFrameQueueRef.current.push(event.payload);
            bridgeTrace('queued frame event', { queueSize: bridgeFrameQueueRef.current.length });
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

    void setupListener();
    return () => {
      disposed = true;
      bridgeFrameQueueRef.current.length = 0;
      if (unlisten) unlisten();
      bridgeTrace('bridge-frame-ready listener disposed');
    };
  }, [drainBridgeFrameQueue]);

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
      const preferredLocale = useSettingsStore.getState().general.language;
      const resolvedLocale = await initializeI18n(preferredLocale);
      if (resolvedLocale !== preferredLocale) {
        useSettingsStore.getState().setLanguage(resolvedLocale);
      }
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
        const bridgeSettings = useSettingsStore.getState().bridge;
        await syncBridgeRuntimeConfig(bridgeSettings);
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
  }, [initTablet, startTablet, cleanupTablet]); // Run once on mount (deps are stable)

  useEffect(() => {
    // 初始化默认文档
    initDocument({
      width: 1920,
      height: 1080,
      dpi: 72,
    });
    setIsReady(true);
  }, [initDocument]);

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
    const intervalMs = Math.max(1, autosaveIntervalMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      void runAutoSaveTick();
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [isReady, settingsLoaded, autosaveIntervalMinutes, runAutoSaveTick]);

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
      void runAutoSaveTick();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [runAutoSaveTick]);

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
    });

    // Ensure panels are closed by default
    closePanel('brush-panel');
    closePanel('gradient-panel');
    closePanel('curves-panel');
    closePanel('history-panel');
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
      <BridgePanel isOpen={showBridgePanel} onClose={() => setShowBridgePanel(false)} />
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
