import { Suspense, useEffect, useState, useRef, useCallback } from 'react';
import { getCurrentWindow, isTauriRuntime } from '@/platform/adapter';
import { ArtboardWorkspace } from './components/Artboard/ArtboardWorkspace';
import type { NewFileCreateValues } from './components/NewFilePanel';
import { useDocumentStore, type ResizeCanvasOptions } from './stores/document';
import { useSelectionStore } from './stores/selection';
import { useTabletStore } from './stores/tablet';
import { useToolStore } from './stores/tool';
import { useSettingsStore, initializeSettings } from './stores/settings';
import {
  getLastWebDraftSaveAtMs,
  getWebDraftAutosaveMinIntervalMs,
  resolveWebDraftAutosaveDelayMs,
  useFileStore,
} from './stores/file';
import { attachShortcutRuntime, isShortcutEventConsumed } from './commands/runtime';
import { restoreStartupBrushPresetSelection } from './stores/startupBrushPreset';
import { usePanelStore } from './stores/panel';
import { useHistoryStore } from './stores/history';
import { useViewportStore } from './stores/viewport';
import { initializeGradientStore } from './stores/gradient';
import { initializeShortcuts, useShortcutStore } from './shortcuts/store';
import { APP_DISPLAY_NAME } from './constants/appMeta';
import { useI18n } from './i18n';
import { initializeLocaleFromSettings } from './i18n/startup';
import { useArtboardStore } from './stores/artboard';
import { useArtboardCanvasWarmup } from './hooks/useArtboardCanvasWarmup';
import { useArtboardCanvasCreateDialog } from './hooks/useArtboardCanvasCreateDialog';
import { useBridgeFrameRuntime } from './hooks/useBridgeFrameRuntime';
import { flushArtboardForExit, waitForArtboardReturnCommit } from './appExitPersistence';
import { dismissStartupShell } from './utils/startupShell';
import { logStartupTrace, startStartupTrace } from './utils/startupTrace';
import { AppOverlays } from './AppOverlays';
import { AppCanvasWorkspace } from './AppCanvasWorkspace';
import { LazyLeftToolbar, LazyRightPanel, LazyToolbar } from './appLazyComponents';
import { useSutuSessionHeartbeat } from '@/hooks/useSutuSessionHeartbeat';
import { getWebSocketBridgeRuntime } from '@/bridge/websocketBridgeRuntime';
import { startArtboardPerf } from '@/artboard/perf';
import {
  resolveBackgroundFillColor,
  syncBridgeRuntimeConfig,
  waitForTauri,
} from './appBridgeShared';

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
    __prepareCanvasSnapshot?: () => Promise<void>;
    __loadLayerImages?: (
      layersData: Array<{
        id: string;
        imageData?: string;
        pngBytes?: Uint8Array | number[] | ArrayBuffer;
        rgbaBytes?: Uint8Array | number[] | ArrayBuffer;
        rgbaWidth?: number;
        rgbaHeight?: number;
        rgbaCodec?: 'raw_rgba' | 'raw_rgba_lz4';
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
  const appMode = useArtboardStore((s) => s.appMode);
  const currentBoard = useArtboardStore((s) => s.currentBoard);
  const currentBoardPath = useArtboardStore((s) => s.currentBoardPath);
  const sutuSession = useArtboardStore((s) => s.sutuSession);
  const linkedSession = useArtboardStore((s) => s.linkedSession);
  const returnCommitState = useArtboardStore((s) => s.returnCommitState);
  const canvasEntryState = useArtboardStore((s) => s.canvasEntryState);
  const canvasHydrationError = useArtboardStore((s) => s.canvasHydrationError);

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

  useSutuSessionHeartbeat(currentBoardPath, sutuSession);
  const { syncBridgeStreamTargetSizeIfNeeded } = useBridgeFrameRuntime({
    settingsLoaded,
    bridgeSettings,
  });
  const selectedItemId = useArtboardStore((s) => s.selectedItemId);
  const keepWarmCanvasMounted = useArtboardCanvasWarmup({
    appMode,
    isReady,
    currentBoard,
    currentBoardPath,
    selectedItemId,
  });
  const isCanvasDocumentMode = appMode === 'canvas-edit' || appMode === 'artboard-inline-edit';
  const isArtboardSceneVisible =
    appMode === 'artboard-browse' || appMode === 'artboard-inline-edit';
  const {
    showArtboardNewCanvasPanel,
    setShowArtboardNewCanvasPanel,
    handleRequestArtboardCreateCanvas,
    handleCreateArtboardCanvas,
  } = useArtboardCanvasCreateDialog(appMode);

  useEffect(() => {
    logStartupTrace('app mounted');
  }, []);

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
  const restoreArtboardOnStartup = useArtboardStore((s) => s.restoreOnStartup);
  const returnToBoard = useArtboardStore((s) => s.returnToBoard);
  const saveCurrentBoard = useArtboardStore((s) => s.saveCurrentBoard);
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
      const finishAppInitPerf = startStartupTrace('app initialize effect');
      // Initialize settings first (load from file, apply CSS variables)
      const finishSettingsPerf = startStartupTrace('app initialize settings');
      await initializeSettings();
      finishSettingsPerf();
      const finishShortcutsPerf = startStartupTrace('app initialize shortcuts');
      await initializeShortcuts();
      finishShortcutsPerf();
      const finishLocalePerf = startStartupTrace('app initialize locale');
      await initializeLocaleFromSettings();
      finishLocalePerf();
      const finishGradientPerf = startStartupTrace('app initialize gradient store');
      await initializeGradientStore();
      finishGradientPerf();

      // Restore brush preset selection metadata from settings file.
      // Runtime brush params come from useToolStore persistence and should not be overridden here.
      const finishBrushPresetPerf = startStartupTrace('app initialize startup brush preset');
      await restoreStartupBrushPresetSelection();
      finishBrushPresetPerf();

      // Use ref to prevent double initialization in StrictMode
      if (tabletInitializedRef.current) return;
      tabletInitializedRef.current = true;

      // Wait for Tauri to be ready
      const tauriReady = await waitForTauri();
      if (!tauriReady) {
        console.warn('[App] Tauri not available, tablet features disabled');
        finishAppInitPerf({ tauri_ready: false });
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
      });

      if (tabletSettings.autoStart) {
        await startTablet();
      }
      finishAppInitPerf({ tauri_ready: true });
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
    if (!settingsLoaded || startupRestoreTriggeredRef.current) return;
    startupRestoreTriggeredRef.current = true;

    const restore = async () => {
      const finishStartupPerf = startArtboardPerf('app startup ready gate');
      const finishRestoreTrace = startStartupTrace('app startup restore');
      logStartupTrace('app startup restore scheduled', {
        app_mode: useArtboardStore.getState().appMode,
      });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      logStartupTrace('app startup restore after double raf');
      const restoredArtboard = await restoreArtboardOnStartup();
      if (restoredArtboard) {
        finishStartupPerf({ restored: 'artboard' });
        finishRestoreTrace({ restored: 'artboard' });
        setIsReady(true);
        return;
      }
      const restoredDocument = await restoreOnStartup();
      if (restoredDocument) {
        finishStartupPerf({ restored: 'document' });
        finishRestoreTrace({ restored: 'document' });
        setIsReady(true);
        return;
      }
      useArtboardStore.getState().setAppMode('canvas-edit');
      await useArtboardStore.getState().clearLinkedSession();
      initDocument({
        width: 1920,
        height: 1080,
        dpi: 72,
      });
      useViewportStore.getState().requestFitOnNextLayoutIfNeeded(1920, 1080);
      finishStartupPerf({ restored: 'new-document' });
      finishRestoreTrace({ restored: 'new-document' });
      setIsReady(true);
    };

    void restore();
  }, [initDocument, restoreArtboardOnStartup, restoreOnStartup, settingsLoaded]);

  useEffect(() => {
    if (!isReady || !settingsLoaded || !isCanvasDocumentMode) return;
    if (!isTauri()) return;
    const intervalMs = Math.max(1, autosaveIntervalMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      void runAutoSaveTick();
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [isCanvasDocumentMode, isReady, settingsLoaded, autosaveIntervalMinutes, runAutoSaveTick]);

  useEffect(() => {
    if (isTauri() || !isCanvasDocumentMode) {
      webDraftDirtySinceRef.current = null;
      return;
    }
    if (!isDocumentDirty) {
      webDraftDirtySinceRef.current = null;
      return;
    }
    if (webDraftDirtySinceRef.current === null) {
      webDraftDirtySinceRef.current = Date.now();
    }
  }, [isCanvasDocumentMode, isDocumentDirty]);

  useEffect(() => {
    if (
      !isCanvasDocumentMode ||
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
    isCanvasDocumentMode,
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
      await flushArtboardForExit({
        hasBoard: currentBoard !== null,
        hasLinkedSession: linkedSession !== null,
        returnToBoard,
        runAutoSaveTick: async () => await runAutoSaveTick(),
        waitForReturnCommit: async () =>
          await waitForArtboardReturnCommit(() => useArtboardStore.getState()),
        saveCurrentBoard,
      });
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
  }, [currentBoard, linkedSession, returnToBoard, runAutoSaveTick, saveCurrentBoard]);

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
      if (appMode === 'artboard-browse') {
        void saveCurrentBoard(false);
        return;
      }
      void flushWebDraftNow('beforeunload');
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [appMode, flushWebDraftNow, saveCurrentBoard]);

  useEffect(() => {
    if (isTauri()) {
      return;
    }

    const handlePageHide = () => {
      if (appMode === 'artboard-browse') {
        void saveCurrentBoard(false);
        return;
      }
      void flushWebDraftNow('pagehide');
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (appMode === 'artboard-browse') {
          void saveCurrentBoard(false);
          return;
        }
        void flushWebDraftNow('visibilitychange');
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [appMode, flushWebDraftNow, saveCurrentBoard]);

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

  const hasStartupShell = currentBoard !== null;

  useEffect(() => {
    if (!hasStartupShell) return;
    logStartupTrace('app startup shell available', {
      app_mode: appMode,
      board_id: currentBoard?.boardId ?? null,
      item_count: currentBoard?.items.length ?? 0,
    });
  }, [appMode, currentBoard, hasStartupShell]);

  useEffect(() => {
    if (!isReady) return;
    logStartupTrace('app ready gate opened', {
      app_mode: appMode,
      has_startup_shell: hasStartupShell,
    });
  }, [appMode, hasStartupShell, isReady]);

  useEffect(() => {
    if (!hasStartupShell && !isReady) return;
    dismissStartupShell();
  }, [hasStartupShell, isReady]);

  if (!isReady && !hasStartupShell) {
    return (
      <div className="loading">
        <span>{t('app.loading', { appName: APP_DISPLAY_NAME })}</span>
      </div>
    );
  }

  function handleCreateNewDocument(v: NewFileCreateValues): void {
    const currentToolBackground = useToolStore.getState().backgroundColor;
    const fillColor = resolveBackgroundFillColor(v.backgroundPreset, currentToolBackground);

    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    useDocumentStore.getState().reset();
    useViewportStore.getState().resetZoom();
    useArtboardStore.getState().setAppMode('canvas-edit');
    void useArtboardStore.getState().clearLinkedSession();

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

  const shouldRenderCanvasWorkspace =
    isCanvasDocumentMode ||
    (appMode === 'artboard-browse' &&
      ((currentBoard !== null && keepWarmCanvasMounted) || returnCommitState !== 'idle'));
  const shouldRenderCanvasChrome = isCanvasDocumentMode;
  const isInlineCanvasWorkspace = appMode === 'artboard-inline-edit';
  const isBackgroundCanvasWorkspace = appMode === 'artboard-browse' && shouldRenderCanvasWorkspace;

  return (
    <div className="app">
      {shouldRenderCanvasChrome ? (
        <Suspense fallback={null}>
          <LazyToolbar />
        </Suspense>
      ) : null}
      <div className="workspace-stage">
        {isArtboardSceneVisible ? (
          <ArtboardWorkspace onRequestCreateCanvas={handleRequestArtboardCreateCanvas} />
        ) : null}
        {shouldRenderCanvasWorkspace ? (
          <AppCanvasWorkspace
            isBackground={isBackgroundCanvasWorkspace}
            isOverlay={isInlineCanvasWorkspace}
            linkedSession={linkedSession}
            canvasEntryState={canvasEntryState}
            canvasHydrationError={canvasHydrationError}
            presentationMode={isInlineCanvasWorkspace ? 'artboard-inline' : 'standalone'}
          />
        ) : null}
      </div>
      {shouldRenderCanvasChrome ? (
        <Suspense fallback={null}>
          <LazyLeftToolbar />
        </Suspense>
      ) : null}
      {shouldRenderCanvasChrome ? (
        <Suspense fallback={null}>
          <LazyRightPanel />
        </Suspense>
      ) : null}
      <AppOverlays
        showPatternLibrary={showPatternLibrary}
        setShowPatternLibrary={setShowPatternLibrary}
        showBrushLibrary={showBrushLibrary}
        setShowBrushLibrary={setShowBrushLibrary}
        showCanvasSizePanel={showCanvasSizePanel}
        setShowCanvasSizePanel={setShowCanvasSizePanel}
        showQuickExportPanel={showQuickExportPanel}
        setShowQuickExportPanel={setShowQuickExportPanel}
        showUnsavedChangesDialog={showUnsavedChangesDialog}
        setShowUnsavedChangesDialog={setShowUnsavedChangesDialog}
        showNewFilePanel={showNewFilePanel}
        setShowNewFilePanel={setShowNewFilePanel}
        showArtboardNewCanvasPanel={showArtboardNewCanvasPanel}
        setShowArtboardNewCanvasPanel={setShowArtboardNewCanvasPanel}
        showDebugPanel={showDebugPanel}
        setShowDebugPanel={setShowDebugPanel}
        resizeCanvas={(options) => {
          const docState = useDocumentStore.getState();
          useArtboardStore.getState().recordResizeSync(options, docState.width, docState.height);
          docState.resizeCanvas(options);
        }}
        saveCurrentDocument={() => useFileStore.getState().save(false)}
        docDefaults={docDefaults}
        artboardCanvasDefaults={docDefaults}
        onCreateNewDocument={handleCreateNewDocument}
        onCreateArtboardCanvas={handleCreateArtboardCanvas}
        canvas={getCanvasElement()}
      />
    </div>
  );
}

export default App;
