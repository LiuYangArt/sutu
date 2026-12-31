import { DeviceRecovery } from './components/DeviceRecovery';
import { removeActiveLayerOrClearSelection } from './commands/deleteSelectionOrLayers';
import { dispatchDocumentAction } from '@/document/actions';
import { Suspense, useEffect, useState, useRef, useCallback } from 'react';
import { getCurrentWindow, isTauriRuntime } from '@/platform/adapter';
import { ArtboardWorkspace } from './components/Artboard/ArtboardWorkspace';
import type { NewFileCreateValues } from './components/NewFilePanel';
import type { CanvasSizePrefill } from './components/CanvasSizePanel/CanvasSizePanel';
import { useDocumentStore } from './stores/document';
import type { DocumentKind } from '@/platform/formats/types';
import { useSelectionStore } from './stores/selection';
import { desktopInput } from '@/platform/runtime';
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
import {
  prepareStartupBrushRuntime,
  preloadStartupBrushLibrary,
} from './stores/startupBrushPreset';
import { usePanelStore } from './stores/panel';
import { useHistoryStore } from './stores/history';
import { useViewportStore } from './stores/viewport';
import { initializeGradientStore } from './stores/gradient';
import { initializeShortcuts, useShortcutStore } from './shortcuts/store';
import { APP_DISPLAY_NAME } from './constants/appMeta';
import { useI18n } from './i18n';
import { initializeLocaleFromSettings } from './i18n/startup';
import { logAppExitEvent } from './appExitDiagnostics';
import { useArtboardStore } from './stores/artboard';
import { useArtboardCanvasWarmup } from './hooks/useArtboardCanvasWarmup';
import { useArtboardCanvasCreateDialog } from './hooks/useArtboardCanvasCreateDialog';
import { useBridgeFrameRuntime } from './hooks/useBridgeFrameRuntime';
import { flushArtboardForExit } from './appExitPersistence';
import { usesArtboardWorkspace, usesCanvasAutosave } from './appPersistMode';
import { waitForPersistIdle } from '@/appExitSaveWait';
import { useAppExitStore } from '@/stores/appExit';
import { AppExitOverlay } from '@/components/AppExitOverlay/AppExitOverlay';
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
import { withAppNewDocumentAnchor, withAppResizeCanvasAnchor } from './appFloatingSelectionAnchors';

declare global {
  interface Window {
    __openPatternLibrary?: () => void;
    __togglePatternLibrary?: () => void;
    __openBrushLibrary?: () => void;
    __toggleBrushLibrary?: () => void;
    __toggleDebugPanel?: () => void;
    __openCanvasSizePanel?: (prefill?: CanvasSizePrefill) => void;
    __openQuickExportPanel?: () => void;
    __requestNewFile?: (mode?: DocumentKind) => void;
    __requestAppExit?: () => void;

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
  const [canvasGeneration, rebuildCanvas] = useState(0);
  const [isReady, setIsReady] = useState(false);
  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [showPatternLibrary, setShowPatternLibrary] = useState(false);
  const [showBrushLibrary, setShowBrushLibrary] = useState(false);
  const [showCanvasSizePanel, setShowCanvasSizePanel] = useState(false);
  const [canvasSizePrefill, setCanvasSizePrefill] = useState<CanvasSizePrefill | null>(null);
  const [showQuickExportPanel, setShowQuickExportPanel] = useState(false);
  const [showNewFilePanel, setShowNewFilePanel] = useState(false);
  const [pendingNewDocumentKind, setPendingNewDocumentKind] = useState<DocumentKind>('canvas');
  const [showUnsavedChangesDialog, setShowUnsavedChangesDialog] = useState(false);
  const settingsLoaded = useSettingsStore((s) => s.isLoaded);
  const bridgeSettings = useSettingsStore((s) => s.bridge);
  const isDocumentDirty = useDocumentStore((s) => s.isDirty);
  const appMode = useArtboardStore((s) => s.appMode);
  const currentBoard = useArtboardStore((s) => s.currentBoard);
  const currentBoardPath = useArtboardStore((s) => s.currentBoardPath);
  const sutuSession = useArtboardStore((s) => s.sutuSession);
  const linkedSession = useArtboardStore((s) => s.linkedSession);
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
  const appInitializeStartedRef = useRef(false);
  const tabletInitializedRef = useRef(false);
  const startupRestoreRef = useRef<Promise<void> | null>(null);
  const brushLibraryPreloadTriggeredRef = useRef(false);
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
  const isCanvasAutosaveMode = usesCanvasAutosave(appMode);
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

  const initTablet = useTabletStore((s) => s.init);
  const startTablet = useTabletStore((s) => s.start);
  const cleanupTablet = useTabletStore((s) => s.cleanup);

  const handleDebugShortcut = useCallback((e: KeyboardEvent) => {
    if (isShortcutEventConsumed(e)) return;
    const shortcutState = useShortcutStore.getState();
    if (shortcutState.initialized) return;
    if (e.shiftKey && e.ctrlKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      setShowDebugPanel((prev) => !prev);
    }
  }, []);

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
  const flushBoardForExit = useArtboardStore((s) => s.flushBoardForExit);
  const persistBoardOnPageHide = useArtboardStore((s) => s.persistBoardOnPageHide);
  const webDraftDirtySinceRef = useRef<number | null>(null);
  const handleDrawingShortcuts = useCallback(
    (e: KeyboardEvent) => {
      if (isShortcutEventConsumed(e)) return;
      const shortcutState = useShortcutStore.getState();
      if (shortcutState.initialized) return;
      if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        window.__requestNewFile?.('canvas');
        return;
      }

      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        fileSave(e.shiftKey); // shiftKey = saveAs
        return;
      }

      if (e.ctrlKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        fileOpen();
        return;
      }

      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        setShowQuickExportPanel(true);
        return;
      }

      if (e.ctrlKey && e.altKey && e.shiftKey && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        if (isSettingsOpen) {
          closeSettings();
        } else {
          openSettings();
        }
        return;
      }

      if (e.ctrlKey && e.key === 'F5') {
        e.preventDefault();
        setShowBrushLibrary((prev) => !prev);
        return;
      }

      if (e.key === 'F5') {
        e.preventDefault();
        togglePanel('brush-panel');
        return;
      }

      if (e.key === 'F6') {
        e.preventDefault();
        setShowPatternLibrary((prev) => !prev);
        return;
      }

      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      const key = e.key.toLowerCase();

      if (key === 'd' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().resetColors();
        return;
      }

      if (key === 'x' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().swapColors();
        return;
      }

      if (key === 'i' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        useToolStore.getState().setTool('eyedropper');
        return;
      }

      if (e.key === 'Backspace' && e.altKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        const brushColor = useToolStore.getState().brushColor;
        void dispatchDocumentAction({ type: 'layer.fill', color: brushColor });
        return;
      }

      if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();

        removeActiveLayerOrClearSelection();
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
    window.__openCanvasSizePanel = (prefill) => {
      setCanvasSizePrefill(prefill ?? null);
      setShowCanvasSizePanel(true);
    };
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
    window.__requestNewFile = (mode = 'canvas') => {
      setPendingNewDocumentKind(mode);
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

  // Initialize app stores and tablet at App level (runs once)
  useEffect(() => {
    const initialize = async () => {
      if (!appInitializeStartedRef.current) {
        appInitializeStartedRef.current = true;
        const finishAppInitPerf = startStartupTrace('app initialize effect');

        const settingsChain = (async () => {
          const finishSettingsPerf = startStartupTrace('app initialize settings');
          await initializeSettings();
          finishSettingsPerf();

          const finishLocalePerf = startStartupTrace('app initialize locale');
          await initializeLocaleFromSettings();
          finishLocalePerf();

          const finishBrushRuntimePerf = startStartupTrace('app initialize startup brush runtime');
          await prepareStartupBrushRuntime();
          finishBrushRuntimePerf();
        })();

        const shortcutsTask = (async () => {
          const finishShortcutsPerf = startStartupTrace('app initialize shortcuts');
          await initializeShortcuts();
          finishShortcutsPerf();
        })();

        const gradientTask = (async () => {
          const finishGradientPerf = startStartupTrace('app initialize gradient store');
          await initializeGradientStore();
          finishGradientPerf();
        })();

        await Promise.all([settingsChain, shortcutsTask, gradientTask]);

        // Use ref to prevent double initialization in StrictMode
        if (tabletInitializedRef.current) {
          finishAppInitPerf({ tauri_ready: false, reused: true });
          return;
        }
        tabletInitializedRef.current = true;

        const input = desktopInput();
        if (input) {
          await initTablet({ backend: input.backend });
          await startTablet();
          const tablet = useTabletStore.getState();
          if (!tablet.isStreaming || tablet.activeBackend !== input.backend)
            throw new Error('Desktop input unavailable');
          finishAppInitPerf({ tauri_ready: false });
          return;
        }

        // Wait for Tauri to be ready
        const tauriReady = await waitForTauri();
        if (!tauriReady) {
          console.warn('[App] Tauri not available, tablet features disabled');
          finishAppInitPerf({ tauri_ready: false });
          return;
        }

        const loadedBridgeSettings = useSettingsStore.getState().bridge;
        try {
          if (isTauri()) {
            await syncBridgeRuntimeConfig(loadedBridgeSettings);
            const docState = useDocumentStore.getState();
            await syncBridgeStreamTargetSizeIfNeeded(
              docState.width > 0 ? docState.width : null,
              docState.height > 0 ? docState.height : null
            );
          } else {
            getWebSocketBridgeRuntime().configure({
              url: loadedBridgeSettings.websocketUrl,
              enableConnection: loadedBridgeSettings.enableConnection,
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
      }
    };

    void initialize();

    // Cleanup only on actual unmount (App never unmounts in normal use)
    return () => {
      if (tabletInitializedRef.current) {
        void cleanupTablet();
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
    if (startupRestoreRef.current) return;

    const restore = async () => {
      const finishStartupPerf = startArtboardPerf('app startup ready gate');
      const finishRestoreTrace = startStartupTrace('app startup restore');
      logStartupTrace('app startup restore scheduled', {
        app_mode: useArtboardStore.getState().appMode,
      });
      const restoredArtboard = await restoreArtboardOnStartup();
      if (restoredArtboard) {
        finishStartupPerf({ restored: 'artboard' });
        finishRestoreTrace({ restored: 'artboard' });
        setIsReady(true);
        return;
      }
      await initializeSettings();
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

    startupRestoreRef.current = restore();
  }, [initDocument, restoreArtboardOnStartup, restoreOnStartup]);

  useEffect(() => {
    if (!isReady || !settingsLoaded || brushLibraryPreloadTriggeredRef.current) return;

    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: number | null = null;
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
      cancelIdleCallback?: (handle: number) => void;
    };

    const runPreload = () => {
      if (cancelled || brushLibraryPreloadTriggeredRef.current) return;
      brushLibraryPreloadTriggeredRef.current = true;
      const finishBrushLibraryPreload = startStartupTrace('app background brush library preload');
      void preloadStartupBrushLibrary()
        .catch((error) => {
          console.warn('[App] Background brush library preload failed', error);
        })
        .finally(() => {
          finishBrushLibraryPreload();
        });
    };

    if (typeof idleWindow.requestIdleCallback === 'function') {
      idleHandle = idleWindow.requestIdleCallback(() => runPreload(), { timeout: 1500 });
    } else {
      timeoutHandle = window.setTimeout(() => runPreload(), 300);
    }

    return () => {
      cancelled = true;
      if (idleHandle !== null) {
        idleWindow.cancelIdleCallback?.(idleHandle);
      }
      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
      }
    };
  }, [isReady, settingsLoaded]);

  useEffect(() => {
    if (!isReady || !settingsLoaded || !isCanvasAutosaveMode) return;
    if (!isTauri()) return;
    const intervalMs = Math.max(1, autosaveIntervalMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      if (useAppExitStore.getState().phase !== 'idle') return;
      void runAutoSaveTick();
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [isCanvasAutosaveMode, isReady, settingsLoaded, autosaveIntervalMinutes, runAutoSaveTick]);

  useEffect(() => {
    if (isTauri() || !isCanvasAutosaveMode) {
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
  }, [isCanvasAutosaveMode, isDocumentDirty]);

  useEffect(() => {
    if (
      !isCanvasAutosaveMode ||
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
    isCanvasAutosaveMode,
    isReady,
    settingsLoaded,
    isDocumentDirty,
    enableContinuousWebDraftAutosave,
    webDraftAutosaveIntervalSeconds,
    webDraftStrokeActive,
    runAutoSaveTick,
  ]);

  async function saveAsAndStay() {
    const state = useAppExitStore.getState();
    if (
      appExitInProgressRef.current ||
      state.phase !== 'error' ||
      useArtboardStore.getState().appMode !== 'canvas-edit'
    )
      return;
    appExitInProgressRef.current = true;
    state.setSaving();
    try {
      if (await fileSave(true)) state.reset();
      else state.setError(useFileStore.getState().error || state.errorMessage);
    } catch (error) {
      state.setError(error instanceof Error ? error.message : String(error));
    } finally {
      appExitInProgressRef.current = false;
    }
  }

  const requestAppExit = useCallback(async (): Promise<boolean> => {
    if (appExitInProgressRef.current) {
      return false;
    }
    const exitRequestedAt = performance.now();
    appExitInProgressRef.current = true;
    useAppExitStore.getState().setSaving();

    try {
      await startupRestoreRef.current;
      await waitForPersistIdle();
      const workspace = useArtboardStore.getState();
      await flushArtboardForExit({
        hasBoard: usesArtboardWorkspace(workspace.appMode) && workspace.currentBoard !== null,
        flushBoard: flushBoardForExit,
        runAutoSaveTick: async () => {
          const saved = await runAutoSaveTick('beforeunload', true, exitRequestedAt);
          if (!saved) {
            const lastError = useFileStore.getState().error;
            if (lastError) {
              throw new Error(lastError);
            }
          }
          return saved;
        },
      });
    } catch (error) {
      appExitInProgressRef.current = false;
      useAppExitStore.getState().setError(error instanceof Error ? error.message : String(error));
      console.error('[App] Autosave on close failed; exit cancelled', error);
      return false;
    }

    if (!isTauri()) {
      appExitInProgressRef.current = false;
      useAppExitStore.getState().reset();
      return false;
    }

    const tauriWindow: ExitWindowHandle = getCurrentWindow();

    try {
      await tauriWindow.destroy();
      return true;
    } catch (error) {
      appExitInProgressRef.current = false;
      useAppExitStore.getState().setError(String(error));
      console.warn('[App] Failed to destroy window after autosave', error);
      return false;
    }
  }, [flushBoardForExit, runAutoSaveTick]);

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
      if (usesArtboardWorkspace(appMode)) {
        void persistBoardOnPageHide().catch((error: unknown) => {
          console.error('[App] Workspace write on page hide failed', error);
        });
        return;
      }
      void flushWebDraftNow('beforeunload');
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [appMode, flushWebDraftNow, persistBoardOnPageHide]);

  useEffect(() => {
    if (isTauri()) {
      return;
    }

    const handlePageHide = () => {
      if (usesArtboardWorkspace(appMode)) {
        void persistBoardOnPageHide().catch((error: unknown) => {
          console.error('[App] Workspace write on page hide failed', error);
        });
        return;
      }
      void flushWebDraftNow('pagehide');
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (usesArtboardWorkspace(appMode)) {
          void persistBoardOnPageHide().catch((error: unknown) => {
            console.error('[App] Workspace write on page hide failed', error);
          });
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
  }, [appMode, flushWebDraftNow, persistBoardOnPageHide]);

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
          event.preventDefault();
          if (appExitInProgressRef.current) return;
          void logAppExitEvent('[AppExit] close requested event received');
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
      metadata: { documentKind: v.documentKind },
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
    (appMode === 'artboard-browse' && currentBoard !== null && keepWarmCanvasMounted);
  const shouldRenderCanvasChrome = isCanvasDocumentMode;
  const isInlineCanvasWorkspace = appMode === 'artboard-inline-edit';
  const isBackgroundCanvasWorkspace = appMode === 'artboard-browse' && shouldRenderCanvasWorkspace;

  return (
    <div className="app">
      <DeviceRecovery remount={() => rebuildCanvas((n) => n + 1)} />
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
            key={canvasGeneration}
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
        canvasSizePrefill={canvasSizePrefill}
        setShowCanvasSizePanel={(value) => {
          setShowCanvasSizePanel(value);
          if (value === false) setCanvasSizePrefill(null);
        }}
        showQuickExportPanel={showQuickExportPanel}
        setShowQuickExportPanel={setShowQuickExportPanel}
        showUnsavedChangesDialog={showUnsavedChangesDialog}
        setShowUnsavedChangesDialog={setShowUnsavedChangesDialog}
        showNewFilePanel={showNewFilePanel}
        pendingNewDocumentKind={pendingNewDocumentKind}
        setPendingNewDocumentKind={setPendingNewDocumentKind}
        setShowNewFilePanel={setShowNewFilePanel}
        showArtboardNewCanvasPanel={showArtboardNewCanvasPanel}
        setShowArtboardNewCanvasPanel={setShowArtboardNewCanvasPanel}
        showDebugPanel={showDebugPanel}
        setShowDebugPanel={setShowDebugPanel}
        resizeCanvas={withAppResizeCanvasAnchor(async (options) => {
          const docState = useDocumentStore.getState();
          if (!(await docState.resizeCanvas(options))) return false;
          useArtboardStore.getState().recordResizeSync(options, docState.width, docState.height);
          return true;
        })}
        saveCurrentDocument={() => useFileStore.getState().save(false)}
        docDefaults={docDefaults}
        artboardCanvasDefaults={docDefaults}
        onCreateNewDocument={withAppNewDocumentAnchor(handleCreateNewDocument)}
        onCreateArtboardCanvas={handleCreateArtboardCanvas}
        canvas={getCanvasElement()}
      />
      <AppExitOverlay
        onSaveAs={appMode === 'canvas-edit' ? saveAsAndStay : undefined}
        onRetry={() => {
          void requestAppExit();
        }}
        onCancelExit={() => {
          useAppExitStore.getState().reset();
        }}
      />
    </div>
  );
}

export default App;
