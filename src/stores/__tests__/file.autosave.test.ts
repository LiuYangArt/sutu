import { beforeEach, describe, expect, it, vi } from 'vitest';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getRuntimeAdapterKind: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  save: vi.fn(),
  open: vi.fn(),
}));

const pathMocks = vi.hoisted(() => ({
  tempDir: vi.fn(),
  join: vi.fn(),
}));

const fsMocks = vi.hoisted(() => ({
  exists: vi.fn(),
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
  mkdir: vi.fn(),
}));

vi.mock('@/platform/adapter', () => ({
  invoke: coreMocks.invoke,
  getRuntimeAdapterKind: coreMocks.getRuntimeAdapterKind,
  save: dialogMocks.save,
  open: dialogMocks.open,
  tempDir: pathMocks.tempDir,
  join: pathMocks.join,
  BaseDirectory: { AppConfig: 'AppConfig' },
  exists: fsMocks.exists,
  readTextFile: fsMocks.readTextFile,
  writeTextFile: fsMocks.writeTextFile,
  mkdir: fsMocks.mkdir,
}));

import { useDocumentStore } from '../document';
import { AUTOSAVE_INPUT_IDLE_MS, useFileStore } from '../file';
import { useSettingsStore } from '../settings';
import { useToastStore } from '../toast';
import { loadPersistedWebCanvasDraft, persistWebCanvasDraft } from '../webCanvasDraftPersistence';
import type { Layer } from '../document';

type ExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageDataRaw?: () => Promise<ImageData | null>;
  __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
  __getLayerImageDataRaw?: (layerId: string) => Promise<ImageData | null>;
  __getLayerBitmapRevision?: (layerId: string) => number | undefined;
  __prepareCanvasSnapshot?: () => Promise<void>;
};

function createLoadedProject() {
  return {
    width: 800,
    height: 600,
    dpi: 72,
    layers: [
      {
        id: 'layer_1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        offsetX: 0,
        offsetY: 0,
      },
    ],
  };
}

const DEFAULT_RASTER_LAYER: Layer = {
  id: 'layer_1',
  name: 'Layer 1',
  type: 'raster',
  visible: true,
  locked: false,
  opacity: 100,
  blendMode: 'normal',
};

function getInvokeCalls(command: string) {
  return coreMocks.invoke.mock.calls.filter(([cmd]) => cmd === command);
}

function getLastPersistedSession<T extends object>(): T {
  const raw =
    fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1]?.[1] ?? '{}';
  return JSON.parse(String(raw)) as T;
}

function setWebRuntime(): void {
  coreMocks.getRuntimeAdapterKind.mockReturnValue('web');
}

function seedSingleRasterDocument(options?: {
  width?: number;
  height?: number;
  dpi?: number;
  isDirty?: boolean;
  layer?: Partial<Layer>;
}): void {
  useDocumentStore.setState({
    width: options?.width ?? 900,
    height: options?.height ?? 700,
    dpi: options?.dpi ?? 72,
    layers: [createRasterLayer(options?.layer)],
    filePath: null,
    fileFormat: null,
    isDirty: options?.isDirty ?? true,
  });
}

function createRasterLayer(overrides?: Partial<Layer>): Layer {
  return {
    ...DEFAULT_RASTER_LAYER,
    ...overrides,
  };
}

function normalizePersistedLayerBytes(
  bytes: number[] | Uint8Array | ArrayBuffer | undefined
): number[] {
  if (bytes instanceof Uint8Array) {
    return Array.from(bytes);
  }
  if (bytes instanceof ArrayBuffer) {
    return Array.from(new Uint8Array(bytes));
  }
  return Array.from(bytes ?? []);
}

async function loadPersistedWebDraftOrThrow() {
  const restored = await loadPersistedWebCanvasDraft();
  expect(restored.kind).toBe('success');
  if (restored.kind !== 'success') {
    throw new Error('expected restored web draft');
  }
  return restored.draft;
}

describe('file store autosave and startup restore', () => {
  let getThumbnailBytesMock: ReturnType<typeof vi.fn>;
  let getFlattenedImageBytesMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    coreMocks.invoke.mockReset();
    coreMocks.getRuntimeAdapterKind.mockReset();
    dialogMocks.save.mockReset();
    dialogMocks.open.mockReset();
    pathMocks.tempDir.mockReset();
    pathMocks.join.mockReset();
    fsMocks.exists.mockReset();
    fsMocks.readTextFile.mockReset();
    fsMocks.writeTextFile.mockReset();
    fsMocks.mkdir.mockReset();

    pathMocks.tempDir.mockResolvedValue('C:/temp/');
    pathMocks.join.mockImplementation(
      (root: string, next: string) => `${root.replace(/\/+$/, '')}/${next}`
    );
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.readTextFile.mockResolvedValue('{}');
    fsMocks.writeTextFile.mockResolvedValue(undefined);
    fsMocks.mkdir.mockResolvedValue(undefined);
    coreMocks.getRuntimeAdapterKind.mockReturnValue('tauri');

    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'save_project_v2') {
        return { success: true, path: payload?.path };
      }
      if (cmd === 'save_workspace_checkpoint') {
        return {
          checkpointId: 'ws_checkpoint_1',
          workspaceDbPath: 'C:/Users/test/AppData/Roaming/com.sutu/workspaces/current/workspace.db',
          recoverable: payload?.request
            ? (payload.request as { clearRecoverable?: boolean }).clearRecoverable !== true
            : true,
        };
      }
      if (cmd === 'load_workspace_recovery') {
        return null;
      }
      if (cmd === 'list_workspace_checkpoints') {
        return [];
      }
      if (cmd === 'load_workspace_checkpoint') {
        return null;
      }
      if (cmd === 'load_project_v2') {
        return createLoadedProject();
      }
      if (cmd === 'delete_file_if_exists') {
        return null;
      }
      if (cmd === 'report_benchmark') {
        return null;
      }
      return null;
    });

    if (!window.requestAnimationFrame) {
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof window.requestAnimationFrame;
    }

    getThumbnailBytesMock = vi.fn().mockResolvedValue([1, 2, 3]);
    getFlattenedImageBytesMock = vi.fn().mockResolvedValue([4, 5, 6]);
    const exportWindow = window as ExportWindow;
    exportWindow.__getThumbnailBytes = getThumbnailBytesMock as unknown as () => Promise<
      number[] | undefined
    >;
    exportWindow.__getFlattenedImageBytes = getFlattenedImageBytesMock as unknown as () => Promise<
      number[] | undefined
    >;
    exportWindow.__getLayerImageBytes = vi.fn().mockResolvedValue(undefined);
    exportWindow.__getLayerBitmapRevision = vi.fn().mockReturnValue(0);
    exportWindow.__prepareCanvasSnapshot = vi.fn(async () => undefined);

    useFileStore.getState().reset();
    useToastStore.setState({ toasts: [] });
    useDocumentStore.getState().reset();
    useDocumentStore.setState({
      width: 1200,
      height: 800,
      dpi: 72,
      layers: [],
      filePath: null,
      fileFormat: null,
      isDirty: false,
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        language: 'en-US',
        languageMode: 'manual',
        autosaveIntervalMinutes: 10,
        desktopWorkspaceCheckpointLimit: 3,
        enableContinuousWebDraftAutosave: true,
        webDraftAutosaveIntervalSeconds: 10,
        openLastFileOnStartup: true,
        recentFiles: [],
        selectionAutoFillEnabled: false,
        selectionAutoFillOpacity: 1,
      },
    }));
  });

  it('persists dirty web drafts into IndexedDB on autosave tick', async () => {
    setWebRuntime();
    useDocumentStore.setState({
      width: 900,
      height: 700,
      dpi: 72,
      layers: [],
      filePath: null,
      fileFormat: null,
      isDirty: true,
    });

    await useFileStore.getState().runAutoSaveTick();

    const restoredDraft = await loadPersistedWebDraftOrThrow();
    expect(restoredDraft.width).toBe(900);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('reuses cached raster PNG bytes when bitmap revision is unchanged', async () => {
    setWebRuntime();
    const getLayerImageBytesMock = vi.fn().mockResolvedValue([9, 8, 7]);
    const getLayerBitmapRevisionMock = vi.fn().mockReturnValue(4);
    const nowSpy = vi.spyOn(Date, 'now');
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImageBytes =
      getLayerImageBytesMock as ExportWindow['__getLayerImageBytes'];
    exportWindow.__getLayerBitmapRevision =
      getLayerBitmapRevisionMock as ExportWindow['__getLayerBitmapRevision'];

    seedSingleRasterDocument();

    try {
      nowSpy.mockReturnValue(100_000);
      const firstSaved = await useFileStore.getState().runAutoSaveTick('idle');
      expect(firstSaved).toBe(true);
      expect(getLayerImageBytesMock).toHaveBeenCalledTimes(1);

      useDocumentStore.setState((state) => ({
        ...state,
        isDirty: true,
        layers: state.layers.map((layer) =>
          layer.id === 'layer_1' ? { ...layer, name: 'Renamed layer' } : layer
        ),
      }));

      nowSpy.mockReturnValue(112_000);
      const secondSaved = await useFileStore.getState().runAutoSaveTick('idle');
      expect(secondSaved).toBe(true);
      expect(getLayerImageBytesMock).toHaveBeenCalledTimes(1);

      const restoredDraft = await loadPersistedWebDraftOrThrow();
      expect(restoredDraft.snapshot.layers[0]?.name).toBe('Renamed layer');
      const normalizedLayerPngBytes = normalizePersistedLayerBytes(
        restoredDraft.snapshot.layers[0]?.layerPngBytes
      );
      expect(normalizedLayerPngBytes).toEqual([9, 8, 7]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('flushes web draft immediately even inside the normal throttle window', async () => {
    setWebRuntime();
    useDocumentStore.setState({ width: 900, height: 700, dpi: 72, layers: [], isDirty: true });

    await useFileStore.getState().runAutoSaveTick();

    useDocumentStore.setState({ width: 1200, height: 800, dpi: 144, layers: [], isDirty: true });
    await useFileStore.getState().flushWebDraftNow();

    const restoredDraft = await loadPersistedWebDraftOrThrow();
    expect(restoredDraft.width).toBe(1200);
    expect(restoredDraft.dpi).toBe(144);
  });

  it('re-exports raster PNG bytes during forced flush even when revision is unchanged', async () => {
    setWebRuntime();
    const getLayerImageBytesMock = vi
      .fn()
      .mockResolvedValueOnce([9, 8, 7])
      .mockResolvedValueOnce([1, 2, 3]);
    const getLayerBitmapRevisionMock = vi.fn().mockReturnValue(4);
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImageBytes =
      getLayerImageBytesMock as ExportWindow['__getLayerImageBytes'];
    exportWindow.__getLayerBitmapRevision =
      getLayerBitmapRevisionMock as ExportWindow['__getLayerBitmapRevision'];

    seedSingleRasterDocument();

    const firstSaved = await useFileStore.getState().runAutoSaveTick('idle');
    expect(firstSaved).toBe(true);

    useDocumentStore.setState((state) => ({
      ...state,
      isDirty: true,
    }));

    const flushed = await useFileStore.getState().flushWebDraftNow('flush');
    expect(flushed).toBe(true);
    expect(getLayerImageBytesMock).toHaveBeenCalledTimes(2);

    const restoredDraft = await loadPersistedWebDraftOrThrow();
    const normalizedLayerPngBytes = normalizePersistedLayerBytes(
      restoredDraft.snapshot.layers[0]?.layerPngBytes
    );
    expect(normalizedLayerPngBytes).toEqual([1, 2, 3]);
  });

  it('re-exports raster PNG bytes after the cache is invalidated for a changed layer', async () => {
    setWebRuntime();
    const getLayerImageBytesMock = vi
      .fn()
      .mockResolvedValueOnce([9, 8, 7])
      .mockResolvedValueOnce([3, 2, 1]);
    const getLayerBitmapRevisionMock = vi.fn().mockReturnValue(4);
    const nowSpy = vi.spyOn(Date, 'now');
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImageBytes =
      getLayerImageBytesMock as ExportWindow['__getLayerImageBytes'];
    exportWindow.__getLayerBitmapRevision =
      getLayerBitmapRevisionMock as ExportWindow['__getLayerBitmapRevision'];

    seedSingleRasterDocument();

    try {
      nowSpy.mockReturnValue(100_000);
      const firstSaved = await useFileStore.getState().runAutoSaveTick('idle');
      expect(firstSaved).toBe(true);

      useFileStore.getState().invalidateWebDraftLayerExportCache('layer_1');
      useDocumentStore.setState((state) => ({ ...state, isDirty: true }));

      nowSpy.mockReturnValue(112_000);
      const secondSaved = await useFileStore.getState().runAutoSaveTick('idle');
      expect(secondSaved).toBe(true);
      expect(getLayerImageBytesMock).toHaveBeenCalledTimes(2);

      const restoredDraft = await loadPersistedWebDraftOrThrow();
      const normalizedLayerPngBytes = normalizePersistedLayerBytes(
        restoredDraft.snapshot.layers[0]?.layerPngBytes
      );
      expect(normalizedLayerPngBytes).toEqual([3, 2, 1]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('skips continuous web draft autosave when the web-only toggle is disabled', async () => {
    setWebRuntime();
    await persistWebCanvasDraft({
      snapshot: {
        width: 900,
        height: 700,
        dpi: 72,
        layers: [],
      },
      sourceName: null,
      fileFormatHint: null,
    });

    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        enableContinuousWebDraftAutosave: false,
      },
    }));
    useDocumentStore.setState({ width: 1200, height: 800, dpi: 144, layers: [], isDirty: true });

    await useFileStore.getState().runAutoSaveTick();

    const restoredDraft = await loadPersistedWebDraftOrThrow();
    expect(restoredDraft.width).toBe(900);
    expect(restoredDraft.dpi).toBe(72);
  });

  it('restores persisted web draft on startup and keeps document untitled', async () => {
    setWebRuntime();
    await persistWebCanvasDraft({
      snapshot: createLoadedProject(),
      sourceName: 'web-draft.ora',
      fileFormatHint: 'ora',
    });

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(true);
    expect(useDocumentStore.getState().width).toBe(800);
    expect(useDocumentStore.getState().height).toBe(600);
    expect(useDocumentStore.getState().filePath).toBeNull();
    expect(useDocumentStore.getState().fileFormat).toBeNull();
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('autosaves unsaved dirty document into desktop workspace recovery and keeps it dirty', async () => {
    useDocumentStore.setState({ isDirty: true, filePath: null, fileFormat: null });

    await useFileStore.getState().runAutoSaveTick();

    const saveCalls = getInvokeCalls('save_workspace_checkpoint');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]?.[1]).toMatchObject({
      request: {
        reason: 'autosave',
        sourceFilePath: null,
        sourceFormatHint: null,
        clearRecoverable: false,
        keepAutosaveCount: 3,
      },
    });
    expect(getThumbnailBytesMock).not.toHaveBeenCalled();
    expect(getFlattenedImageBytesMock).not.toHaveBeenCalled();

    const sessionWrite =
      fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    expect(sessionWrite).toBeDefined();
    expect(String(sessionWrite?.[0])).toBe('autosave-session.json');
    const persisted = JSON.parse(String(sessionWrite?.[1] ?? '{}')) as {
      hasUnsavedTemp?: boolean;
    };
    expect(persisted.hasUnsavedTemp).toBe(false);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('autosaves dirty saved document into desktop workspace recovery instead of overwriting the file', async () => {
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
    });

    await useFileStore.getState().runAutoSaveTick();

    const saveCalls = getInvokeCalls('save_workspace_checkpoint');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]?.[1]).toMatchObject({
      request: {
        reason: 'autosave',
        sourceFilePath: 'C:/work/project.psd',
        sourceFormatHint: 'psd',
        clearRecoverable: false,
        keepAutosaveCount: 3,
      },
    });
    expect(getThumbnailBytesMock).not.toHaveBeenCalled();
    expect(getFlattenedImageBytesMock).not.toHaveBeenCalled();

    const persisted = getLastPersistedSession<{
      hasUnsavedTemp?: boolean;
      lastSavedPath?: string | null;
    }>();
    expect(persisted.hasUnsavedTemp).toBe(false);
    expect(persisted.lastSavedPath).toBe('C:/work/project.psd');
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('skips desktop autosave while paint input is active or recently ended', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
    });

    try {
      nowSpy.mockReturnValue(10_000);
      useFileStore.getState().setWebDraftStrokeActive(true);
      await expect(useFileStore.getState().runAutoSaveTick()).resolves.toBe(false);
      expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);

      useFileStore.getState().setWebDraftStrokeActive(false);
      nowSpy.mockReturnValue(10_000 + AUTOSAVE_INPUT_IDLE_MS - 1);
      await expect(useFileStore.getState().runAutoSaveTick()).resolves.toBe(false);
      expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);

      nowSpy.mockReturnValue(10_000 + AUTOSAVE_INPUT_IDLE_MS);
      await expect(useFileStore.getState().runAutoSaveTick()).resolves.toBe(true);
      expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('force saves a clean desktop canvas for exit recovery', async () => {
    useDocumentStore.setState({
      width: 777,
      height: 555,
      dpi: 72,
      layers: [],
      filePath: null,
      fileFormat: null,
      isDirty: false,
    });

    const saved = await useFileStore.getState().runAutoSaveTick('beforeunload', true);

    expect(saved).toBe(true);
    expect((window as ExportWindow).__prepareCanvasSnapshot).toHaveBeenCalledTimes(1);
    const saveCalls = getInvokeCalls('save_workspace_checkpoint');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]?.[1]).toMatchObject({
      request: {
        reason: 'autosave',
        clearRecoverable: false,
        project: {
          width: 777,
          height: 555,
        },
      },
    });
  });
  it('surfaces desktop workspace autosave failures without falling back to file overwrite', async () => {
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
    });

    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'save_workspace_checkpoint') {
        throw new Error('workspace db locked');
      }
      if (cmd === 'load_project_v2') {
        return createLoadedProject();
      }
      if (cmd === 'save_project_v2') {
        return { success: true, path: payload?.path };
      }
      if (cmd === 'delete_file_if_exists') {
        return null;
      }
      if (cmd === 'report_benchmark') {
        return null;
      }
      return null;
    });

    await useFileStore.getState().runAutoSaveTick();

    const workspaceCalls = getInvokeCalls('save_workspace_checkpoint');
    expect(workspaceCalls.length).toBe(1);
    expect(getInvokeCalls('save_project_v2').length).toBe(0);

    const persisted = getLastPersistedSession<{
      hasUnsavedTemp?: boolean;
      lastSavedPath?: string | null;
    }>();
    expect(persisted.hasUnsavedTemp).toBeUndefined();
    expect(persisted.lastSavedPath).toBeUndefined();
    expect(useFileStore.getState().error).toContain('workspace db locked');
  });

  it('restores desktop workspace recovery even when startup toggle is disabled', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        openLastFileOnStartup: false,
      },
    }));

    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_workspace_recovery') {
        return {
          checkpointId: 'ws_checkpoint_restore',
          reason: 'autosave',
          createdAtMs: 1234,
          sourceFilePath: null,
          sourceFormatHint: null,
          project: createLoadedProject(),
        };
      }
      if (cmd === 'list_workspace_checkpoints') return [];
      if (cmd === 'load_workspace_checkpoint') return null;
      if (cmd === 'report_benchmark') return null;
      return null;
    });

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(true);
    expect(getInvokeCalls('load_workspace_recovery').length).toBe(1);
    expect(useDocumentStore.getState().width).toBe(800);
    expect(useDocumentStore.getState().height).toBe(600);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });
  it('restores desktop workspace recovery first and keeps unsynced edits dirty', async () => {
    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'load_workspace_recovery') {
        return {
          checkpointId: 'ws_checkpoint_restore',
          reason: 'autosave',
          createdAtMs: 1234,
          sourceFilePath: 'C:/work/recovered.psd',
          sourceFormatHint: 'psd',
          project: createLoadedProject(),
        };
      }
      if (cmd === 'list_workspace_checkpoints') {
        return [];
      }
      if (cmd === 'load_workspace_checkpoint') {
        return null;
      }
      if (cmd === 'load_project_v2') {
        return createLoadedProject();
      }
      if (cmd === 'save_project_v2') {
        return { success: true, path: payload?.path };
      }
      if (cmd === 'delete_file_if_exists') {
        return null;
      }
      if (cmd === 'report_benchmark') {
        return null;
      }
      return null;
    });

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(true);
    expect(getInvokeCalls('load_workspace_recovery').length).toBe(1);
    expect(getInvokeCalls('load_project_v2').length).toBe(0);
    expect(useDocumentStore.getState().filePath).toBe('C:/work/recovered.psd');
    expect(useDocumentStore.getState().fileFormat).toBe('psd');
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('lists and opens a chosen desktop workspace checkpoint', async () => {
    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_workspace_checkpoints') {
        return [
          {
            checkpointId: 'ws_checkpoint_listed',
            reason: 'autosave',
            createdAtMs: 1234,
            sourceFilePath: 'C:/work/listed.ora',
            sourceFormatHint: 'ora',
            isRecoverableHead: true,
            isActiveHead: true,
            isLastManualSyncHead: false,
          },
        ];
      }
      if (cmd === 'load_workspace_checkpoint') {
        return {
          checkpointId: 'ws_checkpoint_listed',
          reason: 'autosave',
          createdAtMs: 1234,
          sourceFilePath: 'C:/work/listed.ora',
          sourceFormatHint: 'ora',
          project: createLoadedProject(),
        };
      }
      if (cmd === 'load_workspace_recovery') {
        return null;
      }
      return null;
    });

    const listed = await useFileStore.getState().listDesktopWorkspaceCheckpoints();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.checkpointId).toBe('ws_checkpoint_listed');

    const opened = await useFileStore
      .getState()
      .openDesktopWorkspaceCheckpoint('ws_checkpoint_listed');
    expect(opened).toBe(true);
    expect(useDocumentStore.getState().filePath).toBe('C:/work/listed.ora');
    expect(useDocumentStore.getState().fileFormat).toBe('ora');
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('restores temp autosave first and keeps document untitled', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        hasUnsavedTemp: true,
        lastSavedPath: 'C:/work/last.ora',
      })
    );

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(true);
    const loadV2Calls = getInvokeCalls('load_project_v2');
    expect(loadV2Calls.length).toBe(1);
    expect(loadV2Calls[0]?.[1]).toMatchObject({ path: 'C:/temp/sutu-autosave.ora' });
    expect(useDocumentStore.getState().filePath).toBeNull();
    expect(useDocumentStore.getState().fileFormat).toBeNull();
  });

  it('falls back to last saved file when temp autosave is corrupted', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        hasUnsavedTemp: true,
        lastSavedPath: 'C:/work/last.ora',
      })
    );

    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'load_project_v2') {
        const path = String(payload?.path ?? '');
        if (path === 'C:/temp/sutu-autosave.ora') {
          throw new Error('ZIP error: invalid Zip archive');
        }
        return createLoadedProject();
      }
      if (cmd === 'delete_file_if_exists') {
        return null;
      }
      if (cmd === 'report_benchmark') {
        return null;
      }
      return null;
    });

    const restored = await useFileStore.getState().restoreOnStartup();
    expect(restored).toBe(true);

    const loadV2Calls = getInvokeCalls('load_project_v2');
    expect(loadV2Calls.length).toBe(2);
    expect(loadV2Calls[0]?.[1]).toMatchObject({ path: 'C:/temp/sutu-autosave.ora' });
    expect(loadV2Calls[1]?.[1]).toMatchObject({ path: 'C:/work/last.ora' });

    const deleteCalls = getInvokeCalls('delete_file_if_exists');
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0]?.[1]).toMatchObject({ path: 'C:/temp/sutu-autosave.ora' });

    const lastPersisted = getLastPersistedSession<{
      hasUnsavedTemp?: boolean;
      lastSavedPath?: string | null;
    }>();
    expect(lastPersisted.hasUnsavedTemp).toBe(false);
    expect(lastPersisted.lastSavedPath).toBe('C:/work/last.ora');
  });

  it('does not restore when startup toggle is disabled', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        openLastFileOnStartup: false,
      },
    }));

    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        hasUnsavedTemp: true,
        lastSavedPath: 'C:/work/last.ora',
      })
    );

    const restored = await useFileStore.getState().restoreOnStartup();
    expect(restored).toBe(false);

    const loadCalls = getInvokeCalls('load_project_v2');
    expect(loadCalls.length).toBe(0);
  });

  it('clears a missing last saved path before attempting startup restore', async () => {
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        hasUnsavedTemp: false,
        lastSavedPath: 'C:/work/missing.ora',
      })
    );
    fsMocks.exists.mockImplementation(async (path: string, options?: { baseDir?: string }) => {
      if (options?.baseDir === 'AppConfig') {
        return true;
      }
      return path !== 'C:/work/missing.ora';
    });

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(false);
    expect(getInvokeCalls('load_project_v2')).toHaveLength(0);
    expect(useSettingsStore.getState().general.recentFiles).toEqual([]);
    expect(useFileStore.getState().error).toBeNull();

    const lastPersisted = getLastPersistedSession<{
      hasUnsavedTemp?: boolean;
      lastSavedPath?: string | null;
    }>();
    expect(lastPersisted.hasUnsavedTemp).toBe(false);
    expect(lastPersisted.lastSavedPath).toBeNull();
  });

  it('tracks opened file into recent list', async () => {
    await useFileStore.getState().openPath('C:/work/recent-test.ora', {
      asUntitled: false,
      rememberAsLastSaved: true,
      clearUnsavedTemp: true,
      trackRecent: true,
    });

    expect(useSettingsStore.getState().general.recentFiles).toEqual(['C:/work/recent-test.ora']);
  });

  it('prunes missing recent files on startup', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        openLastFileOnStartup: false,
        recentFiles: ['C:/work/exists-a.psd', 'C:/work/missing.ora', 'C:/work/exists-b.ora'],
      },
    }));

    fsMocks.exists.mockImplementation(async (path: string) => path !== 'C:/work/missing.ora');

    const restored = await useFileStore.getState().restoreOnStartup();
    expect(restored).toBe(false);
    expect(useSettingsStore.getState().general.recentFiles).toEqual([
      'C:/work/exists-a.psd',
      'C:/work/exists-b.ora',
    ]);
  });

  it('saves desktop PSD through raw IPC without calling JSON save', async () => {
    dialogMocks.save.mockResolvedValue('C:/work/raw.psd');
    const layerRaw = new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1);
    const flattenedRaw = new ImageData(new Uint8ClampedArray([5, 6, 7, 8]), 1, 1);
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImageDataRaw = vi.fn().mockResolvedValue(layerRaw);
    exportWindow.__getFlattenedImageDataRaw = vi.fn().mockResolvedValue(flattenedRaw);
    const getLayerImageBytesMock = vi.fn().mockResolvedValue([9, 9, 9]);
    exportWindow.__getLayerImageBytes =
      getLayerImageBytesMock as ExportWindow['__getLayerImageBytes'];
    useDocumentStore.setState({
      width: 1,
      height: 1,
      dpi: 72,
      layers: [DEFAULT_RASTER_LAYER],
      activeLayerId: 'layer_1',
      selectedLayerIds: ['layer_1'],
      layerSelectionAnchorId: 'layer_1',
      filePath: null,
      fileFormat: null,
      isDirty: true,
    });
    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'save_project_v2_raw') return { success: true, path: 'C:/work/raw.psd' };
      if (cmd === 'delete_file_if_exists') return null;
      throw new Error(`Unexpected invoke: ${cmd}`);
    });

    const saved = await useFileStore.getState().save(false);

    expect(saved).toBe(true);
    expect(getInvokeCalls('save_project_v2_raw').length).toBe(1);
    expect(getInvokeCalls('save_project_v2').length).toBe(0);
    expect(getLayerImageBytesMock).not.toHaveBeenCalled();
    const rawFrame = getInvokeCalls('save_project_v2_raw')[0]?.[1];
    expect(rawFrame).toBeInstanceOf(Uint8Array);
    const headerLength =
      ((rawFrame as Uint8Array)[8] ?? 0) |
      (((rawFrame as Uint8Array)[9] ?? 0) << 8) |
      (((rawFrame as Uint8Array)[10] ?? 0) << 16) |
      (((rawFrame as Uint8Array)[11] ?? 0) << 24);
    const header = JSON.parse(
      new TextDecoder().decode((rawFrame as Uint8Array).slice(12, 12 + headerLength))
    ) as {
      project: { layers: Array<{ layerPngBytes?: unknown }>; flattenedPngBytes?: unknown };
      layerBlobs: Array<{ layerId: string; offset: number; byteLength: number }>;
      flattenedBlob: { offset: number; byteLength: number } | null;
    };
    expect(header.project.layers[0]?.layerPngBytes).toBeUndefined();
    expect(header.project.flattenedPngBytes).toBeUndefined();
    expect(header.layerBlobs).toEqual([
      { layerId: 'layer_1', width: 1, height: 1, offset: 0, byteLength: 4, codec: 'raw_rgba' },
    ]);
    expect(header.flattenedBlob).toMatchObject({ offset: 4, byteLength: 4 });
  });

  it('falls back to JSON save when raw IPC returns failure', async () => {
    dialogMocks.save.mockResolvedValue('C:/work/raw-fallback.psd');
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImageDataRaw = vi
      .fn()
      .mockResolvedValue(new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1));
    exportWindow.__getFlattenedImageDataRaw = vi
      .fn()
      .mockResolvedValue(new ImageData(new Uint8ClampedArray([5, 6, 7, 8]), 1, 1));
    const getLayerImageBytesMock = vi.fn().mockResolvedValue([9, 9, 9]);
    exportWindow.__getLayerImageBytes =
      getLayerImageBytesMock as ExportWindow['__getLayerImageBytes'];
    useDocumentStore.setState({
      width: 1,
      height: 1,
      dpi: 72,
      layers: [DEFAULT_RASTER_LAYER],
      activeLayerId: 'layer_1',
      selectedLayerIds: ['layer_1'],
      layerSelectionAnchorId: 'layer_1',
      filePath: null,
      fileFormat: null,
      isDirty: true,
    });
    coreMocks.invoke.mockImplementation(
      async (cmd: string, payload?: Record<string, unknown> | Uint8Array) => {
        if (cmd === 'save_project_v2_raw') return { success: false, error: 'raw failed' };
        if (cmd === 'save_project_v2')
          return { success: true, path: (payload as { path?: string }).path };
        if (cmd === 'delete_file_if_exists') return null;
        return null;
      }
    );

    const saved = await useFileStore.getState().save(false);

    expect(saved).toBe(true);
    expect(getInvokeCalls('save_project_v2_raw').length).toBe(1);
    const jsonCalls = getInvokeCalls('save_project_v2');
    expect(jsonCalls.length).toBe(1);
    expect(getLayerImageBytesMock).toHaveBeenCalledTimes(1);
    expect(jsonCalls[0]?.[1]).toMatchObject({
      path: 'C:/work/raw-fallback.psd',
      format: 'psd',
      project: {
        layers: [expect.objectContaining({ layerPngBytes: [9, 9, 9] })],
        flattenedPngBytes: [4, 5, 6],
      },
    });
  });
  it('clears temp autosave after first manual save', async () => {
    dialogMocks.save.mockResolvedValue('C:/work/newdoc.ora');
    useDocumentStore.setState({
      filePath: null,
      fileFormat: null,
      isDirty: true,
      layers: [],
    });

    const saved = await useFileStore.getState().save(false);
    expect(saved).toBe(true);

    const deleteCalls = getInvokeCalls('delete_file_if_exists');
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0]?.[1]).toMatchObject({ path: 'C:/temp/sutu-autosave.ora' });
    expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);
    const saveCalls = getInvokeCalls('save_project_v2');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]?.[1]).toMatchObject({
      path: 'C:/work/newdoc.ora',
      format: 'ora',
      workspaceCheckpoint: {
        reason: 'manual-save-sync',
        sourceFilePath: 'C:/work/newdoc.ora',
        sourceFormatHint: 'ora',
        clearRecoverable: true,
        keepAutosaveCount: 3,
      },
    });
  });
});
