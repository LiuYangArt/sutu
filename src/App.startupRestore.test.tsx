import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type MockLinkedSession = {
  boardId: string;
  boardPath: string;
  itemId: string;
  viewport: {
    scale: number;
    offsetX: number;
    offsetY: number;
  };
  selectedItemId: string;
  storageKind: string;
  sourcePath: string;
  sourceWebObjectId: null;
  sourceFormat: string;
  isBoardTempPath: boolean;
};

function createLinkedSession(): MockLinkedSession {
  return {
    boardId: 'board-1',
    boardPath: '/tmp/board.sutu',
    itemId: 'item-1',
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    selectedItemId: 'item-1',
    storageKind: 'desktop-file',
    sourcePath: '/tmp/file.ora',
    sourceWebObjectId: null,
    sourceFormat: 'ora',
    isBoardTempPath: false,
  };
}

const adapterMocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => false),
  getCurrentWindow: vi.fn(() => ({
    hide: vi.fn(async () => undefined),
    show: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
    onCloseRequested: vi.fn(
      async (_handler: (event: { preventDefault: () => void }) => Promise<void> | void) => () =>
        undefined
    ),
  })),
}));

const documentState = vi.hoisted(() => ({
  isDirty: false,
  width: 0,
  height: 0,
  layers: [],
  activeLayerId: null,
  selectedLayerIds: [],
  filePath: null,
  fileFormat: null,
  initDocument: vi.fn(),
  reset: vi.fn(),
}));

const viewportState = vi.hoisted(() => ({
  requestFitOnNextLayoutIfNeeded: vi.fn(),
  resetZoom: vi.fn(),
  scale: 1,
  offsetX: 0,
  offsetY: 0,
}));

const artboardState = vi.hoisted(() => ({
  appMode: 'artboard-browse' as 'artboard-browse' | 'canvas-edit' | 'artboard-inline-edit',
  currentBoard: null,
  currentBoardPath: null,
  sutuSession: null,
  linkedSession: createLinkedSession() as MockLinkedSession | null,
  canvasEntryState: 'idle',
  canvasHydrationError: null,
  selectedItemId: null,
  restoreOnStartup: vi.fn(async () => false),
  saveCurrentBoard: vi.fn(async () => true),
  returnToBoard: vi.fn(async () => true),
  setAppMode: vi.fn((mode: 'artboard-browse' | 'canvas-edit' | 'artboard-inline-edit') => {
    artboardState.appMode = mode;
  }),
  clearLinkedSession: vi.fn(async () => {
    artboardState.linkedSession = null;
  }),
}));

const settingsState = vi.hoisted(() => ({
  isLoaded: true,
  isOpen: false,
  bridge: {
    websocketUrl: 'ws://127.0.0.1:1234',
    enableConnection: false,
  },
  tablet: {
    backend: 'pointerevent',
    pollingRate: 120,
    pressureCurve: 'linear',
    autoStart: false,
  },
  general: {
    autosaveIntervalMinutes: 10,
    enableContinuousWebDraftAutosave: false,
    webDraftAutosaveIntervalSeconds: 10,
    language: 'en-US',
    languageMode: 'manual',
  },
  setNewFileLastUsed: vi.fn(),
  syncSettingsPanelOpen: vi.fn(),
  openSettings: vi.fn(),
  closeSettings: vi.fn(),
}));

const fileState = vi.hoisted(() => ({
  save: vi.fn(async () => true),
  open: vi.fn(async () => true),
  runAutoSaveTick: vi.fn(async () => true),
  flushWebDraftNow: vi.fn(async () => true),
  restoreOnStartup: vi.fn(async () => false),
  webDraftStrokeActive: false,
}));

const panelState = vi.hoisted(() => ({
  panels: {},
  togglePanel: vi.fn(),
  registerPanel: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
}));

const shortcutState = vi.hoisted(() => ({
  initialized: true,
}));

const tabletState = vi.hoisted(() => ({
  init: vi.fn(async () => undefined),
  start: vi.fn(async () => undefined),
  cleanup: vi.fn(),
}));

const bridgeMocks = vi.hoisted(() => ({
  syncBridgeStreamTargetSizeIfNeeded: vi.fn(async () => undefined),
}));

const startupTraceMocks = vi.hoisted(() => ({
  logStartupTrace: vi.fn(),
  startStartupTrace: vi.fn(() => vi.fn()),
  startArtboardPerf: vi.fn(() => vi.fn()),
}));

const lifecycleMocks = vi.hoisted(() => ({
  attachShortcutRuntime: vi.fn(() => () => undefined),
  initializeSettings: vi.fn(async () => undefined),
  initializeShortcuts: vi.fn(async () => undefined),
  initializeLocaleFromSettings: vi.fn(async () => undefined),
  initializeGradientStore: vi.fn(async () => undefined),
  prepareStartupBrushRuntime: vi.fn(async () => undefined),
  preloadStartupBrushLibrary: vi.fn(async () => undefined),
  restoreStartupBrushPresetSelection: vi.fn(async () => undefined),
  waitForTauri: vi.fn(async () => false),
  syncBridgeRuntimeConfig: vi.fn(async () => undefined),
  dismissStartupShell: vi.fn(),
}));

function createSelectorHook<T extends object>(
  state: T
): {
  (selector: (snapshot: T) => unknown): unknown;
  getState: () => T;
} {
  const hook = ((selector: (snapshot: T) => unknown) => selector(state)) as {
    (selector: (snapshot: T) => unknown): unknown;
    getState: () => T;
  };
  hook.getState = () => state;
  return hook;
}

vi.mock('./platform/adapter', () => ({
  isTauriRuntime: adapterMocks.isTauriRuntime,
  getCurrentWindow: adapterMocks.getCurrentWindow,
}));

vi.mock('./components/Artboard/ArtboardWorkspace', () => ({
  ArtboardWorkspace: () => <div data-testid="artboard-workspace" />,
}));

vi.mock('./stores/document', () => ({
  useDocumentStore: createSelectorHook(documentState),
}));

vi.mock('./stores/selection', () => ({
  useSelectionStore: Object.assign(
    (selector?: ((state: { hasSelection: boolean }) => unknown) | undefined) =>
      selector ? selector({ hasSelection: false }) : undefined,
    {
      getState: () => ({ hasSelection: false, deselectAll: vi.fn() }),
    }
  ),
}));

vi.mock('./stores/tablet', () => ({
  useTabletStore: createSelectorHook(tabletState),
}));

vi.mock('./stores/tool', () => ({
  useToolStore: Object.assign(
    (selector?: ((state: { backgroundColor: string }) => unknown) | undefined) =>
      selector ? selector({ backgroundColor: '#ffffff' }) : undefined,
    {
      getState: () => ({
        backgroundColor: '#ffffff',
        resetColors: vi.fn(),
        swapColors: vi.fn(),
        setTool: vi.fn(),
        brushColor: '#000000',
      }),
    }
  ),
}));

vi.mock('./stores/settings', () => ({
  useSettingsStore: createSelectorHook(settingsState),
  initializeSettings: lifecycleMocks.initializeSettings,
}));

vi.mock('./stores/file', () => ({
  useFileStore: createSelectorHook(fileState),
  getLastWebDraftSaveAtMs: vi.fn(() => 0),
  getWebDraftAutosaveMinIntervalMs: vi.fn(() => 1000),
  resolveWebDraftAutosaveDelayMs: vi.fn(() => 1000),
}));

vi.mock('./commands/runtime', () => ({
  attachShortcutRuntime: lifecycleMocks.attachShortcutRuntime,
  isShortcutEventConsumed: vi.fn(() => false),
}));

vi.mock('./stores/startupBrushPreset', () => ({
  prepareStartupBrushRuntime: lifecycleMocks.prepareStartupBrushRuntime,
  preloadStartupBrushLibrary: lifecycleMocks.preloadStartupBrushLibrary,
  restoreStartupBrushPresetSelection: lifecycleMocks.restoreStartupBrushPresetSelection,
}));

vi.mock('./stores/panel', () => ({
  usePanelStore: createSelectorHook(panelState),
}));

vi.mock('./stores/history', () => ({
  useHistoryStore: {
    getState: () => ({ clear: vi.fn() }),
  },
}));

vi.mock('./stores/viewport', () => ({
  useViewportStore: createSelectorHook(viewportState),
}));

vi.mock('./stores/gradient', () => ({
  initializeGradientStore: lifecycleMocks.initializeGradientStore,
}));

vi.mock('./shortcuts/store', () => ({
  initializeShortcuts: lifecycleMocks.initializeShortcuts,
  useShortcutStore: {
    getState: () => shortcutState,
  },
}));

vi.mock('./constants/appMeta', () => ({
  APP_DISPLAY_NAME: 'Sutu',
}));

vi.mock('./i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    currentLocale: 'en-US',
  }),
}));

vi.mock('./i18n/startup', () => ({
  initializeLocaleFromSettings: lifecycleMocks.initializeLocaleFromSettings,
}));

vi.mock('./stores/artboard', () => ({
  useArtboardStore: createSelectorHook(artboardState),
}));

vi.mock('./hooks/useArtboardCanvasWarmup', () => ({
  useArtboardCanvasWarmup: vi.fn(() => false),
}));

vi.mock('./hooks/useArtboardCanvasCreateDialog', () => ({
  useArtboardCanvasCreateDialog: vi.fn(() => ({
    showArtboardNewCanvasPanel: false,
    setShowArtboardNewCanvasPanel: vi.fn(),
    handleRequestArtboardCreateCanvas: vi.fn(),
    handleCreateArtboardCanvas: vi.fn(),
  })),
}));

vi.mock('./hooks/useBridgeFrameRuntime', () => ({
  useBridgeFrameRuntime: () => ({
    syncBridgeStreamTargetSizeIfNeeded: bridgeMocks.syncBridgeStreamTargetSizeIfNeeded,
  }),
}));

vi.mock('./appExitPersistence', () => ({
  flushArtboardForExit: vi.fn(async () => undefined),
}));

vi.mock('./utils/startupShell', () => ({
  dismissStartupShell: lifecycleMocks.dismissStartupShell,
}));

vi.mock('./utils/startupTrace', () => ({
  logStartupTrace: startupTraceMocks.logStartupTrace,
  startStartupTrace: startupTraceMocks.startStartupTrace,
}));

vi.mock('./AppOverlays', () => ({
  AppOverlays: () => null,
}));

vi.mock('./AppCanvasWorkspace', () => ({
  AppCanvasWorkspace: () => <div data-testid="canvas-workspace" />,
}));

vi.mock('./appLazyComponents', () => ({
  LazyToolbar: () => <div data-testid="toolbar" />,
  LazyLeftToolbar: () => <div data-testid="left-toolbar" />,
  LazyRightPanel: () => <div data-testid="right-panel" />,
}));

vi.mock('@/hooks/useSutuSessionHeartbeat', () => ({
  useSutuSessionHeartbeat: vi.fn(),
}));

vi.mock('@/bridge/websocketBridgeRuntime', () => ({
  getWebSocketBridgeRuntime: () => ({
    configure: vi.fn(),
  }),
}));

vi.mock('@/artboard/perf', () => ({
  startArtboardPerf: startupTraceMocks.startArtboardPerf,
}));

vi.mock('./appBridgeShared', () => ({
  resolveBackgroundFillColor: vi.fn(() => '#ffffff'),
  syncBridgeRuntimeConfig: lifecycleMocks.syncBridgeRuntimeConfig,
  waitForTauri: lifecycleMocks.waitForTauri,
}));

import { flushArtboardForExit } from './appExitPersistence';
import { useAppExitStore } from './stores/appExit';
import App from './App';

describe('App startup restore fallback', () => {
  beforeEach(() => {
    useAppExitStore.getState().reset();
    adapterMocks.isTauriRuntime.mockReturnValue(false);
    artboardState.appMode = 'artboard-browse';
    artboardState.currentBoard = null;
    artboardState.currentBoardPath = null;
    artboardState.linkedSession = createLinkedSession();
    artboardState.restoreOnStartup.mockClear();
    artboardState.restoreOnStartup.mockResolvedValue(false);
    artboardState.setAppMode.mockClear();
    artboardState.clearLinkedSession.mockClear();

    documentState.initDocument.mockClear();
    viewportState.requestFitOnNextLayoutIfNeeded.mockClear();
    fileState.restoreOnStartup.mockClear();
    fileState.restoreOnStartup.mockResolvedValue(false);
    settingsState.isLoaded = true;
    lifecycleMocks.initializeSettings.mockClear();
    lifecycleMocks.initializeSettings.mockResolvedValue(undefined);
    lifecycleMocks.prepareStartupBrushRuntime.mockClear();
    lifecycleMocks.preloadStartupBrushLibrary.mockClear();
    lifecycleMocks.dismissStartupShell.mockClear();
    vi.mocked(flushArtboardForExit).mockClear();

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('falls back to canvas edit mode when both startup restore paths miss', async () => {
    render(<App />);

    await waitFor(() => {
      expect(artboardState.restoreOnStartup).toHaveBeenCalledTimes(1);
      expect(fileState.restoreOnStartup).toHaveBeenCalledTimes(1);
      expect(artboardState.setAppMode).toHaveBeenCalledWith('canvas-edit');
      expect(artboardState.clearLinkedSession).toHaveBeenCalledTimes(1);
      expect(documentState.initDocument).toHaveBeenCalledWith({
        width: 1920,
        height: 1080,
        dpi: 72,
      });
      expect(viewportState.requestFitOnNextLayoutIfNeeded).toHaveBeenCalledWith(1920, 1080);
    });

    expect(screen.getByTestId('toolbar')).toBeInTheDocument();
    expect(screen.queryByTestId('artboard-workspace')).not.toBeInTheDocument();
  });

  it('keeps failed exit open through cancelled and successful Save As', async () => {
    adapterMocks.isTauriRuntime.mockReturnValue(true);
    artboardState.appMode = 'canvas-edit';
    artboardState.currentBoard = null;
    artboardState.linkedSession = null;
    const destroy = vi.fn(async () => undefined);
    adapterMocks.getCurrentWindow.mockReturnValue({
      hide: vi.fn(),
      show: vi.fn(),
      destroy,
      onCloseRequested: vi.fn(
        async (_handler: (event: { preventDefault: () => void }) => Promise<void> | void) => () =>
          undefined
      ),
    });
    vi.mocked(flushArtboardForExit).mockRejectedValueOnce(Error('disk full'));
    fileState.save.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<App />);
    await screen.findByTestId('toolbar');
    window.__requestAppExit?.();
    fireEvent.click(await screen.findByTestId('exit-save-as'));
    await waitFor(() => expect(useAppExitStore.getState().phase).toBe('error'));
    expect(fileState.save).toHaveBeenCalledWith(true);
    fireEvent.click(await screen.findByTestId('exit-save-as'));
    await waitFor(() => expect(useAppExitStore.getState().phase).toBe('idle'));
    expect(destroy).not.toHaveBeenCalled();
  });

  it('uses canvas autosave on exit when canvas-edit still has a stale artboard loaded', async () => {
    adapterMocks.isTauriRuntime.mockReturnValue(true);
    artboardState.appMode = 'canvas-edit';
    artboardState.currentBoard = { boardId: 'board-1', items: [] } as never;
    artboardState.linkedSession = null;

    render(<App />);

    await waitFor(() => expect(screen.getByTestId('toolbar')).toBeInTheDocument());
    window.__requestAppExit?.();

    await waitFor(() => {
      expect(flushArtboardForExit).toHaveBeenCalledWith(
        expect.objectContaining({
          hasBoard: false,
        })
      );
    });
  });

  it('starts artboard restore immediately without waiting for settingsLoaded or brush library preload', async () => {
    settingsState.isLoaded = false;
    artboardState.restoreOnStartup.mockResolvedValue(true);

    render(<App />);

    await waitFor(() => {
      expect(artboardState.restoreOnStartup).toHaveBeenCalledTimes(1);
    });
    expect(lifecycleMocks.preloadStartupBrushLibrary).not.toHaveBeenCalled();
  });

  it('schedules background brush library preload only after startup is ready and settings are loaded', async () => {
    const idleCallbacks: IdleRequestCallback[] = [];
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const originalRequestIdleCallback = idleWindow.requestIdleCallback;
    const originalCancelIdleCallback = idleWindow.cancelIdleCallback;
    idleWindow.requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    });
    idleWindow.cancelIdleCallback = vi.fn();

    try {
      settingsState.isLoaded = true;
      artboardState.restoreOnStartup.mockResolvedValue(true);

      render(<App />);

      await waitFor(() => {
        expect(artboardState.restoreOnStartup).toHaveBeenCalledTimes(1);
        expect(idleCallbacks.length).toBe(1);
      });
      expect(lifecycleMocks.preloadStartupBrushLibrary).not.toHaveBeenCalled();

      idleCallbacks[0]!({
        didTimeout: false,
        timeRemaining: () => 50,
      });

      await waitFor(() => {
        expect(lifecycleMocks.preloadStartupBrushLibrary).toHaveBeenCalledTimes(1);
      });
    } finally {
      idleWindow.requestIdleCallback = originalRequestIdleCallback;
      idleWindow.cancelIdleCallback = originalCancelIdleCallback;
    }
  });

  it('calls event.preventDefault synchronously on duplicate close requests while exit save is in flight', async () => {
    let closeHandler: ((event: { preventDefault: () => void }) => Promise<void> | void) | null =
      null;
    const destroyMock = vi.fn(async () => undefined);
    adapterMocks.isTauriRuntime.mockReturnValue(true);
    adapterMocks.getCurrentWindow.mockReturnValue({
      hide: vi.fn(async () => undefined),
      show: vi.fn(async () => undefined),
      destroy: destroyMock,
      onCloseRequested: vi.fn(async (handler) => {
        closeHandler = handler;
        return () => undefined;
      }),
    });
    lifecycleMocks.waitForTauri.mockResolvedValue(true);
    artboardState.appMode = 'canvas-edit';
    artboardState.currentBoard = null;
    artboardState.linkedSession = null;

    let finishExitFlush: (() => void) | null = null;
    vi.mocked(flushArtboardForExit).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishExitFlush = resolve;
        })
    );

    render(<App />);

    await waitFor(() => {
      expect(closeHandler).not.toBeNull();
    });

    const firstEvent = { preventDefault: vi.fn() };
    const firstClosePromise = closeHandler!(firstEvent);
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(finishExitFlush).not.toBeNull();
    });

    // Second X / Alt+F4 while first save is still in flight must also synchronously preventDefault
    // and never destroy the window prematurely.
    const secondEvent = { preventDefault: vi.fn() };
    const secondClosePromise = closeHandler!(secondEvent);
    expect(secondEvent.preventDefault).toHaveBeenCalledTimes(1);
    await secondClosePromise;
    expect(destroyMock).not.toHaveBeenCalled();

    finishExitFlush!();
    await firstClosePromise;
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('destroys window cleanly when clean saved file exit short-circuits', async () => {
    let closeHandler: ((event: { preventDefault: () => void }) => Promise<void> | void) | null =
      null;
    const destroyMock = vi.fn(async () => undefined);
    adapterMocks.isTauriRuntime.mockReturnValue(true);
    adapterMocks.getCurrentWindow.mockReturnValue({
      hide: vi.fn(async () => undefined),
      show: vi.fn(async () => undefined),
      destroy: destroyMock,
      onCloseRequested: vi.fn(async (handler) => {
        closeHandler = handler;
        return () => undefined;
      }),
    });
    lifecycleMocks.waitForTauri.mockResolvedValue(true);
    artboardState.appMode = 'canvas-edit';
    artboardState.currentBoard = null;
    artboardState.linkedSession = null;
    fileState.runAutoSaveTick.mockResolvedValueOnce(true);
    vi.mocked(flushArtboardForExit).mockImplementationOnce(async ({ runAutoSaveTick }) => {
      const ok = await runAutoSaveTick();
      if (!ok) throw new Error('expected ok');
    });

    render(<App />);

    await waitFor(() => {
      expect(closeHandler).not.toBeNull();
    });

    const event = { preventDefault: vi.fn() };
    await closeHandler!(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(fileState.runAutoSaveTick).toHaveBeenCalledWith(
      'beforeunload',
      true,
      expect.any(Number)
    );
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });
});
