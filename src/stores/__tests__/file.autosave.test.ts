import * as switchDrafts from '../switchDrafts';
import { documentTarget, prepareWrite } from '@/document/transactions';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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

import { useAppExitStore } from '../appExit';
import {
  markLayerContentChanged,
  resetCanvasContentActivityForTests,
} from '../canvasContentActivity';
import { getLastDesktopWorkspaceSaveMetrics } from '../desktopWorkspaceMetrics';
import { waitForDesktopPersistIdle } from '../desktopPersistenceQueue';
import { setDesktopWorkspaceCheckpointTransport } from '../desktopWorkspacePersistence';
import { useDocumentStore } from '../document';
import { AUTOSAVE_INPUT_IDLE_MS, useFileStore } from '../file';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '../floatingSelectionSession';
import { useSettingsStore } from '../settings';
import { useToastStore } from '../toast';
import { useTransformToolbarStore } from '../transformToolbar';
import { loadPersistedWebCanvasDraft, persistWebCanvasDraft } from '../webCanvasDraftPersistence';
import {
  PNG_SIGNATURE_BYTES,
  WORKSPACE_CHECKPOINT_RAW_MAGIC_BYTES,
  WORKSPACE_CHECKPOINT_RAW_VERSION,
  WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN,
  readWorkspaceRecoveryFrame,
  type WorkspaceCheckpointRawHeader,
} from '../workspaceCheckpointRawFrame';
import type { Layer } from '../document';

type ExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageDataRaw?: () => Promise<ImageData | null>;
  __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
  __getLayerImagePng?: (layerId: string) => Promise<
    | {
        bytes: Uint8Array;
        source: 'gpu' | 'cpu';
        timing?: {
          gpuReadbackMs: number;
          imageBitmapMs: number;
          pngEncodeMs: number;
          allocatedTileCount: number;
        };
      }
    | undefined
  >;
  __getLayerImageDataRaw?: (layerId: string) => Promise<ImageData | null>;
  __getLayerBitmapRevision?: (layerId: string) => number | undefined;
  __prepareCanvasSnapshot?: () => Promise<void>;
};

function makeFakePngBytes(tagByte: number): Uint8Array {
  return Uint8Array.from([...PNG_SIGNATURE_BYTES, tagByte, 0x00, 0x01, 0x02]);
}

function decodeWorkspaceRawFrame(frame: Uint8Array): {
  magic: string;
  version: number;
  header: WorkspaceCheckpointRawHeader;
  blobs: Uint8Array;
} {
  const magic = String.fromCharCode(frame[0] ?? 0, frame[1] ?? 0, frame[2] ?? 0, frame[3] ?? 0);
  const version =
    (frame[4] ?? 0) | ((frame[5] ?? 0) << 8) | ((frame[6] ?? 0) << 16) | ((frame[7] ?? 0) << 24);
  const headerLength =
    (frame[8] ?? 0) | ((frame[9] ?? 0) << 8) | ((frame[10] ?? 0) << 16) | ((frame[11] ?? 0) << 24);
  const headerEnd = WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN + headerLength;
  const header = JSON.parse(
    new TextDecoder().decode(frame.slice(WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN, headerEnd))
  ) as WorkspaceCheckpointRawHeader;
  return {
    magic,
    version,
    header,
    blobs: frame.slice(headerEnd),
  };
}

function recoveryFrame(
  checkpointId: string,
  sourceFilePath: string | null,
  sourceFormatHint: string | null
) {
  const png = makeFakePngBytes(42);
  const header = new TextEncoder().encode(
    JSON.stringify({
      checkpointId,
      reason: 'autosave',
      createdAtMs: 1234,
      sourceFilePath,
      sourceFormatHint,
      project: createLoadedProject(),
      layerBlobs: [{ layerId: 'layer_1', offset: 0, byteLength: png.length }],
    })
  );
  const frame = new Uint8Array(WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN + header.length + png.length);
  frame.set(WORKSPACE_CHECKPOINT_RAW_MAGIC_BYTES);
  const view = new DataView(frame.buffer);
  view.setUint32(4, WORKSPACE_CHECKPOINT_RAW_VERSION, true);
  view.setUint32(8, header.length, true);
  frame.set(header, WORKSPACE_CHECKPOINT_RAW_PREFIX_LEN);
  frame.set(png, frame.length - png.length);
  return frame.buffer;
}

function mockRecoveryLoader() {
  const loader = vi.fn(async () => undefined);
  vi.stubGlobal('__loadLayerImages', loader);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return loader;
}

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
      if (cmd === 'save_workspace_checkpoint_raw') {
        const frame = payload as unknown as Uint8Array;
        const decoded = decodeWorkspaceRawFrame(frame);
        return {
          checkpointId: 'ws_checkpoint_raw_1',
          workspaceDbPath: 'C:/Users/test/AppData/Roaming/com.sutu/workspaces/current/workspace.db',
          recoverable: decoded.header.clearRecoverable !== true,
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
    exportWindow.__getLayerImagePng = vi.fn().mockResolvedValue(undefined);
    exportWindow.__getLayerBitmapRevision = vi.fn().mockReturnValue(0);
    exportWindow.__prepareCanvasSnapshot = vi.fn(async () => undefined);

    useAppExitStore.getState().reset();
    clearFloatingSelectionSession();
    useTransformToolbarStore.getState().reset();
    resetCanvasContentActivityForTests();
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

  it('defers background web drafts until pen up before persisting to IndexedDB', async () => {
    setWebRuntime();
    seedSingleRasterDocument();
    useDocumentStore.setState({ layers: [] });
    const file = useFileStore.getState();
    file.setWebDraftStrokeActive(true);
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(false);
    file.setWebDraftStrokeActive(false);
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(true);

    const restoredDraft = await loadPersistedWebDraftOrThrow();
    expect(restoredDraft.width).toBe(900);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('never persists mixed layer revisions if a document commit wins the draft read', async () => {
    setWebRuntime();
    seedSingleRasterDocument();
    const api = window as ExportWindow;
    const file = useFileStore.getState();
    api.__getLayerBitmapRevision = () => 3;
    const read = vi
      .fn()
      .mockImplementationOnce(async () => {
        const write = prepareWrite(
          {
            ...documentTarget(),
            layerId: 'a',
            selectionGeneration: 1,
            expectedSelectionRevision: null,
          },
          () => true
        );
        expect(write?.commit(() => true)).toBe(true);
        return [1];
      })
      .mockResolvedValue([2]);
    api.__getLayerImageBytes = read;
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(false);
    expect((await loadPersistedWebCanvasDraft()).kind).not.toBe('success');
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect((await loadPersistedWebCanvasDraft()).kind).toBe('success');
  });

  it('discards an idle draft if a complete stroke overlaps PNG encoding without finishing the stroke', async () => {
    setWebRuntime();
    seedSingleRasterDocument();
    const api = window as ExportWindow;
    const file = useFileStore.getState();
    api.__getLayerBitmapRevision = () => 7;
    const read = vi
      .fn()
      .mockImplementationOnce(async () => {
        file.setWebDraftStrokeActive(true);
        file.setWebDraftStrokeActive(false);
        return [1];
      })
      .mockResolvedValue([2]);
    api.__getLayerImageBytes = read;
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(false);
    expect(api.__prepareCanvasSnapshot).not.toHaveBeenCalled();
    await expect(file.runAutoSaveTick('idle')).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith(expect.any(String), 'recovery');
    expect(api.__prepareCanvasSnapshot).not.toHaveBeenCalled();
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

    const saveCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    expect(saveCalls.length).toBe(1);
    const frame = saveCalls[0]?.[1] as Uint8Array;
    expect(frame).toBeInstanceOf(Uint8Array);
    const decoded = decodeWorkspaceRawFrame(frame);
    expect(decoded.magic).toBe('SUWC');
    expect(decoded.version).toBe(1);
    expect(decoded.header).toMatchObject({
      reason: 'autosave',
      sourceFilePath: null,
      sourceFormatHint: null,
      clearRecoverable: false,
      keepAutosaveCount: 3,
    });
    expect(getThumbnailBytesMock).not.toHaveBeenCalled();
    expect(getFlattenedImageBytesMock).not.toHaveBeenCalled();

    // Session defaults are unchanged (lastSavedPath=null, hasUnsavedTemp=false), so no disk write IPC.
    expect(fsMocks.writeTextFile).not.toHaveBeenCalled();
    expect(fsMocks.mkdir).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });

  it('autosaves dirty saved document into desktop workspace recovery instead of overwriting the file', async () => {
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
    });

    await useFileStore.getState().runAutoSaveTick();

    const saveCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    expect(saveCalls.length).toBe(1);
    const decoded = decodeWorkspaceRawFrame(saveCalls[0]?.[1] as Uint8Array);
    expect(decoded.header).toMatchObject({
      reason: 'autosave',
      sourceFilePath: 'C:/work/project.psd',
      sourceFormatHint: 'psd',
      clearRecoverable: false,
      keepAutosaveCount: 3,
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
      expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);

      useFileStore.getState().setWebDraftStrokeActive(false);
      nowSpy.mockReturnValue(10_000 + AUTOSAVE_INPUT_IDLE_MS - 1);
      await expect(useFileStore.getState().runAutoSaveTick()).resolves.toBe(false);
      expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);

      nowSpy.mockReturnValue(10_000 + AUTOSAVE_INPUT_IDLE_MS);
      await expect(useFileStore.getState().runAutoSaveTick()).resolves.toBe(true);
      expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('force saves a clean desktop untitled canvas for exit recovery', async () => {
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
    const saveCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    expect(saveCalls.length).toBe(1);
    const decoded = decodeWorkspaceRawFrame(saveCalls[0]?.[1] as Uint8Array);
    expect(decoded.header).toMatchObject({
      reason: 'autosave',
      clearRecoverable: false,
      project: {
        width: 777,
        height: 555,
      },
    });
  });
  it('surfaces desktop workspace autosave failures without falling back to file overwrite or json switch', async () => {
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
    });

    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'save_workspace_checkpoint_raw') {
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

    const saved = await useFileStore.getState().runAutoSaveTick();

    expect(saved).toBe(false);
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(1);
    expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);
    expect(getInvokeCalls('save_project_v2').length).toBe(0);

    const persisted = getLastPersistedSession<{
      hasUnsavedTemp?: boolean;
      lastSavedPath?: string | null;
    }>();
    expect(persisted.hasUnsavedTemp).toBeUndefined();
    expect(persisted.lastSavedPath).toBeUndefined();
    expect(useFileStore.getState().error).toContain('workspace db locked');
  });

  it('packs raster PNG bytes into SUWC raw frame without Array.from and supports json transport mode', async () => {
    const pngBytes = makeFakePngBytes(0x42);
    const getLayerPngMock = vi.fn().mockResolvedValue({
      bytes: pngBytes,
      source: 'gpu',
      timing: {
        gpuReadbackMs: 12.5,
        imageBitmapMs: 4.2,
        pngEncodeMs: 25.3,
        allocatedTileCount: 9,
      },
    });
    const getLayerBytesMock = vi.fn().mockResolvedValue([1, 2, 3]);
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImagePng = getLayerPngMock;
    exportWindow.__getLayerImageBytes = getLayerBytesMock;

    seedSingleRasterDocument({ width: 1024, height: 768 });
    markLayerContentChanged('layer_1');

    const savedRaw = await useFileStore.getState().runAutoSaveTick('beforeunload', true);
    expect(savedRaw).toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);
    expect(getLayerBytesMock).not.toHaveBeenCalled();

    const rawCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    expect(rawCalls.length).toBe(1);
    const decoded = decodeWorkspaceRawFrame(rawCalls[0]?.[1] as Uint8Array);
    expect(decoded.magic).toBe('SUWC');
    expect(decoded.header.project.layers[0]?.layerPngBytes).toBeUndefined();
    expect(decoded.header.layerBlobs).toEqual([
      { layerId: 'layer_1', offset: 0, byteLength: pngBytes.byteLength },
    ]);
    expect(Array.from(decoded.blobs)).toEqual(Array.from(pngBytes));

    const metrics = getLastDesktopWorkspaceSaveMetrics();
    expect(metrics).toMatchObject({
      trigger: 'beforeunload',
      transport: 'raw',
      width: 1024,
      height: 768,
      layerCount: 1,
      reusedLayerCount: 0,
      readbackLayerCount: 1,
      allocatedTileCount: 9,
      gpuReadbackMs: 12.5,
      imageBitmapMs: 4.2,
      pngEncodeMs: 25.3,
    });

    // Switch transport to json for A/B comparison, bump content version to force re-read.
    setDesktopWorkspaceCheckpointTransport('json');
    markLayerContentChanged('layer_1');
    const savedJson = await useFileStore.getState().runAutoSaveTick('beforeunload', true);
    expect(savedJson).toBe(true);
    const jsonCalls = getInvokeCalls('save_workspace_checkpoint');
    expect(jsonCalls.length).toBe(1);
    expect(jsonCalls[0]?.[1]).toMatchObject({
      request: {
        project: {
          layers: [
            expect.objectContaining({
              id: 'layer_1',
              layerPngBytes: Array.from(pngBytes),
            }),
          ],
        },
      },
    });
    expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('json');
  });

  it('reuses cached Uint8Array layer PNG when content version is unchanged and invalidates on GPU version bump', async () => {
    const pngV1 = makeFakePngBytes(0x11);
    const pngV2 = makeFakePngBytes(0x22);
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValueOnce({ bytes: pngV1, source: 'gpu' })
      .mockResolvedValueOnce({ bytes: pngV2, source: 'gpu' });
    (window as ExportWindow).__getLayerImagePng = getLayerPngMock;

    seedSingleRasterDocument({ width: 512, height: 512 });
    markLayerContentChanged('layer_1');

    // First autosave exports layer_1 and caches it by contentVersion.
    await expect(useFileStore.getState().runAutoSaveTick('idle')).resolves.toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);

    // Rename layer (metadata changes, contentVersion unchanged): must NOT short-circuit,
    // must reuse cached Uint8Array without re-reading GPU.
    useDocumentStore.setState((state) => ({
      ...state,
      isDirty: true,
      layers: state.layers.map((layer) =>
        layer.id === 'layer_1' ? { ...layer, name: 'Renamed Layer' } : layer
      ),
    }));
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);
    expect(getLastDesktopWorkspaceSaveMetrics()).toMatchObject({
      transport: 'raw',
      reusedLayerCount: 1,
      readbackLayerCount: 0,
    });

    // GPU undo/redo/transform/filter bumps layer content version -> cache must invalidate and re-read!
    markLayerContentChanged('layer_1');
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(2);
    const rawCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    const latestFrame = rawCalls[rawCalls.length - 1]?.[1] as Uint8Array;
    expect(Array.from(decodeWorkspaceRawFrame(latestFrame).blobs)).toEqual(Array.from(pngV2));
  });

  it('never caches or short-circuits raster layers with null content version or cpu source', async () => {
    const pngV1 = makeFakePngBytes(0x31);
    const pngV2 = makeFakePngBytes(0x32);
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValueOnce({ bytes: pngV1, source: 'gpu' })
      .mockResolvedValueOnce({ bytes: pngV2, source: 'cpu' })
      .mockResolvedValueOnce({ bytes: pngV2, source: 'gpu' });
    (window as ExportWindow).__getLayerImagePng = getLayerPngMock;

    seedSingleRasterDocument({ width: 256, height: 256 });
    // Content version is null (never marked) -> cannot cache or short-circuit.
    await expect(useFileStore.getState().runAutoSaveTick('idle')).resolves.toBe(true);
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(2);

    // Even when version is known, previous read was source='cpu' so it was not cached.
    markLayerContentChanged('layer_1');
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getLayerPngMock).toHaveBeenCalledTimes(3);
  });

  it('only logs exit timings to the backend when enabled and includes the wait before capture', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    try {
      expect(await useFileStore.getState().runAutoSaveTick('idle', true)).toBe(true);
      expect(getInvokeCalls('log_frontend_event')).toHaveLength(0);
      vi.stubGlobal('__SUTU_WORKSPACE_PERF__', true);
      const requestedAt = performance.now() - 120;
      expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true, requestedAt)).toBe(
        true
      );
      const metrics = getLastDesktopWorkspaceSaveMetrics();
      expect(metrics?.waitQueueMs).toBeGreaterThanOrEqual(120);
      expect(metrics?.totalMs).toBeGreaterThanOrEqual(120);
      expect(getInvokeCalls('log_frontend_event')[0]?.[1]).toEqual({
        message: `[DesktopWorkspaceSave] ${JSON.stringify(metrics)}`,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads CPU pixels again even with a known layer version', async () => {
    seedSingleRasterDocument();
    markLayerContentChanged('layer_1');
    const read = vi.fn().mockResolvedValue({ bytes: makeFakePngBytes(1), source: 'cpu' });
    (window as ExportWindow).__getLayerImagePng = read;
    expect(await useFileStore.getState().runAutoSaveTick('idle')).toBe(true);
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('audits a durable older snapshot without acknowledging the next edit on exit', async () => {
    seedSingleRasterDocument();
    markLayerContentChanged('layer_1');
    (window as ExportWindow).__getLayerImagePng = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(1), source: 'gpu' });
    const audit: import('../file').AutosaveAudit = {};
    coreMocks.invoke.mockImplementationOnce(async () => {
      markLayerContentChanged('layer_1');
      return { recoverable: true, checkpointId: 'older' };
    });
    const tick = useFileStore.getState().runAutoSaveTick;
    expect(await tick('idle', false, undefined, undefined, audit)).toBe(false);
    expect(audit.receipt).toMatchObject({ binding: 'superseded', checkpointId: 'older' });
    const old = audit.receipt?.target.contentVersion;
    expect(await tick('beforeunload', true, undefined, undefined, audit)).toBe(true);
    expect(audit.receipt?.binding).toBe('current');
    expect(audit.receipt?.target.contentVersion).not.toBe(old);
    expect(getInvokeCalls('save_workspace_checkpoint_raw')).toHaveLength(2);
    markLayerContentChanged('layer_1');
    coreMocks.invoke.mockResolvedValueOnce({ recoverable: false });
    expect(await tick('beforeunload', true, undefined, undefined, audit)).toBe(false);
    expect(audit.receipt).toBeUndefined();
  });

  it('retries the session update if writing it failed after the checkpoint committed', async () => {
    seedSingleRasterDocument();
    markLayerContentChanged('layer_1');
    useDocumentStore.setState({ filePath: 'C:/work/test.ora', fileFormat: 'ora' });
    (window as ExportWindow).__getLayerImagePng = vi.fn().mockResolvedValue({
      bytes: makeFakePngBytes(1),
      source: 'gpu',
    });
    fsMocks.writeTextFile.mockRejectedValueOnce(new Error('Session write denied'));
    const audit: import('../file').AutosaveAudit = {};
    expect(
      await useFileStore
        .getState()
        .runAutoSaveTick('beforeunload', true, undefined, undefined, audit)
    ).toBe(false);
    expect(audit.receipt?.binding).toBe('unconfirmed');
    expect(useFileStore.getState().error).toContain('Session write denied');
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(true);
    expect(fsMocks.writeTextFile).toHaveBeenCalledTimes(2);
  });

  it('rejects an unconfirmed checkpoint and edits during the exit transaction', async () => {
    seedSingleRasterDocument();
    markLayerContentChanged('layer_1');
    (window as ExportWindow).__getLayerImagePng = vi.fn().mockResolvedValue({
      bytes: makeFakePngBytes(1),
      source: 'gpu',
    });
    coreMocks.invoke.mockResolvedValueOnce({ recoverable: false });
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(false);
    coreMocks.invoke.mockImplementationOnce(async () => {
      markLayerContentChanged('layer_1');
      return { recoverable: true, checkpointId: 'old' };
    });
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(false);
    expect(useFileStore.getState().error).toContain('changed while committing');
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(true);
    expect(getInvokeCalls('save_workspace_checkpoint_raw')).toHaveLength(3);
  });

  it('keeps metadata changed during Ctrl+S dirty and waits for the session write', async () => {
    seedSingleRasterDocument({ width: 1, height: 1 });
    markLayerContentChanged('layer_1');
    dialogMocks.save.mockResolvedValue('C:/work/changed.ora');
    (window as ExportWindow).__getLayerImageDataRaw = vi
      .fn()
      .mockResolvedValue(new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1));
    (window as ExportWindow).__getLayerImagePng = vi.fn().mockResolvedValue({
      bytes: makeFakePngBytes(1),
      source: 'gpu',
    });
    coreMocks.invoke.mockImplementationOnce(async () => {
      useDocumentStore.setState({ layers: [createRasterLayer({ visible: false })] });
      return { success: true, workspaceSynced: true };
    });
    let finish!: () => void;
    fsMocks.writeTextFile.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    const saving = useFileStore.getState().save();
    await vi.waitFor(() => expect(fsMocks.writeTextFile).toHaveBeenCalled());
    let idle = false;
    const waiting = waitForDesktopPersistIdle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);
    finish();
    await waiting;
    expect(await saving).toBe(true);
    expect(useDocumentStore.getState().isDirty).toBe(true);
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(true);
    const frame = getInvokeCalls('save_workspace_checkpoint_raw')[0]![1] as Uint8Array;
    expect(decodeWorkspaceRawFrame(frame).header.project.layers[0]?.visible).toBe(false);
  });

  function mockDraftStore() {
    mockRecoveryLoader();
    (window as ExportWindow).__getLayerImagePng = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(1), source: 'gpu' });
    const store = vi.spyOn(switchDrafts, 'storeDraft').mockResolvedValue(undefined);
    onTestFinished(() => {
      store.mockRestore();
    });
    return store;
  }
  it('keeps the dirty document mounted when draft storage refuses the write', async () => {
    seedSingleRasterDocument();
    const initial = useDocumentStore.getState();
    const store = mockDraftStore().mockRejectedValueOnce(Error('quota'));
    expect(
      await useFileStore.getState().openPath('C:/work/B.ora', { suppressErrorLog: true })
    ).toBe(false);
    expect(store).toHaveBeenCalledOnce();
    expect(useDocumentStore.getState().layers).toBe(initial.layers);
    expect(useDocumentStore.getState().isDirty).toBe(true);
    expect(useFileStore.getState().error).toBeTruthy();
  });
  it.each(['edit', 'supersede', 'failed'])(
    'preserves the live document on %s during decode',
    async (mode) => {
      seedSingleRasterDocument();
      const initial = useDocumentStore.getState().layers;
      const store = mockDraftStore();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      coreMocks.invoke.mockImplementationOnce(async () => {
        await gate;
        if (mode === 'failed') throw Error('decode failed');
        return createLoadedProject();
      });
      const options = {
        suppressErrorLog: true,
        trackRecent: false,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
      };
      const first = useFileStore.getState().openPath('C:/work/A.ora', options);
      await vi.waitFor(() => expect(getInvokeCalls('load_project_v2')).toHaveLength(1));
      if (mode === 'edit') markLayerContentChanged('layer_1');
      const second =
        mode === 'supersede'
          ? useFileStore.getState().openPath('C:/work/B.ora', options)
          : undefined;
      release();
      expect(await first).toBe(false);
      if (second) {
        expect(await second).toBe(true);
        expect(store).toHaveBeenCalledOnce();
        expect(useDocumentStore.getState().filePath).toBe('C:/work/B.ora');
      } else expect(useDocumentStore.getState().layers).toBe(initial);
      expect(useFileStore.getState().isLoading).toBe(false);
    }
  );

  it('dismisses the previous canvas recovery head only on clean exit after switching files', async () => {
    const draft = mockDraftStore();
    seedSingleRasterDocument();
    markLayerContentChanged('layer_1');
    (window as ExportWindow).__getLayerImagePng = vi.fn().mockResolvedValue({
      bytes: makeFakePngBytes(1),
      source: 'gpu',
    });
    expect(await useFileStore.getState().runAutoSaveTick('idle')).toBe(true);
    expect(await useFileStore.getState().openPath('C:/work/other.ora')).toBe(true);
    expect(draft).toHaveBeenCalledOnce();
    expect(getInvokeCalls('dismiss_workspace_recovery')).toHaveLength(0);
    expect(await useFileStore.getState().runAutoSaveTick('beforeunload', true)).toBe(true);
    expect(getInvokeCalls('dismiss_workspace_recovery')[0]?.[1]).toEqual({
      checkpointId: 'ws_checkpoint_raw_1',
    });
    expect(getInvokeCalls('save_workspace_checkpoint_raw')).toHaveLength(1);
  });

  it('short-circuits exit save when HEAD_RECOVERABLE already matches current fingerprint', async () => {
    const pngBytes = makeFakePngBytes(0x55);
    const getLayerPngMock = vi.fn().mockResolvedValue({ bytes: pngBytes, source: 'gpu' });
    (window as ExportWindow).__getLayerImagePng = getLayerPngMock;

    seedSingleRasterDocument({ width: 640, height: 480 });
    markLayerContentChanged('layer_1');

    // Scheduled autosave writes HEAD_RECOVERABLE.
    await expect(useFileStore.getState().runAutoSaveTick('idle')).resolves.toBe(true);
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(1);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);

    // Exit with zero edits -> short-circuits completely!
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(1);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);
    expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('short-circuit-recoverable');
  });

  it('skips writing recovery checkpoint on exit for a clean file saved with Ctrl+S', async () => {
    dialogMocks.save.mockResolvedValue('C:/work/clean-save.ora');
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(0x66), source: 'gpu' });
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImagePng = getLayerPngMock;
    exportWindow.__getLayerImageDataRaw = vi
      .fn()
      .mockResolvedValue(new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1));

    seedSingleRasterDocument({ width: 1, height: 1, isDirty: true });
    markLayerContentChanged('layer_1');

    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'save_project_v2_raw') return { success: true, path: 'C:/work/clean-save.ora' };
      if (cmd === 'delete_file_if_exists') return null;
      return null;
    });

    await expect(useFileStore.getState().save(false)).resolves.toBe(true);
    expect(useDocumentStore.getState().filePath).toBe('C:/work/clean-save.ora');
    expect(useDocumentStore.getState().isDirty).toBe(false);

    // Exit without edits after Ctrl+S -> skips writing HEAD_RECOVERABLE.
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);
    expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);
    expect(getLayerPngMock).not.toHaveBeenCalled();
    expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('short-circuit-clean-file');
  });

  it('skips writing recovery checkpoint on exit for an opened clean file with no edits', async () => {
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(0x77), source: 'gpu' });
    const exportWindow = window as ExportWindow & {
      __loadLayerImages?: (layers: Array<{ id: string }>) => Promise<void>;
    };
    exportWindow.__getLayerImagePng = getLayerPngMock;
    exportWindow.__loadLayerImages = vi.fn(async (layers: Array<{ id: string }>) => {
      for (const layer of layers) {
        markLayerContentChanged(layer.id);
      }
    });
    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_project_v2') {
        return {
          ...createLoadedProject(),
          layers: [
            {
              ...createLoadedProject().layers[0]!,
              layerPngBytes: makeFakePngBytes(0x77),
            },
          ],
        };
      }
      return null;
    });

    try {
      await expect(
        useFileStore.getState().openPath('C:/work/opened-clean.ora', {
          asUntitled: false,
          rememberAsLastSaved: true,
          clearUnsavedTemp: true,
        })
      ).resolves.toBe(true);

      await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(
        true
      );
      expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);
      expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);
      expect(getLayerPngMock).not.toHaveBeenCalled();
      expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('short-circuit-clean-file');
    } finally {
      delete exportWindow.__loadLayerImages;
    }
  });

  it('records clean-file baseline after deferred canvas hydration so exit still short-circuits', async () => {
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(0x78), source: 'gpu' });
    const exportWindow = window as ExportWindow & {
      __loadLayerImages?: (layers: Array<{ id: string }>) => Promise<void>;
    };
    delete exportWindow.__loadLayerImages;
    exportWindow.__getLayerImagePng = getLayerPngMock;

    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_project_v2') {
        return {
          ...createLoadedProject(),
          layers: [
            {
              ...createLoadedProject().layers[0]!,
              layerPngBytes: makeFakePngBytes(0x78),
            },
          ],
        };
      }
      return null;
    });

    try {
      await expect(
        useFileStore.getState().openPath('C:/work/deferred-clean.ora', {
          asUntitled: false,
          rememberAsLastSaved: true,
          clearUnsavedTemp: true,
        })
      ).resolves.toBe(true);

      const exit = useFileStore.getState().runAutoSaveTick('beforeunload', true);
      await Promise.resolve();
      expect(getLayerPngMock).not.toHaveBeenCalled();
      // Canvas mounts later, registers __loadLayerImages, and signals ready.
      let markHydrationDone!: () => void;
      const hydrationDone = new Promise<void>((resolve) => {
        markHydrationDone = resolve;
      });
      exportWindow.__loadLayerImages = vi.fn(async (layers: Array<{ id: string }>) => {
        for (const layer of layers) {
          markLayerContentChanged(layer.id);
        }
        markHydrationDone();
      });
      window.dispatchEvent(new Event('sutu:layer-image-loader-ready'));
      await hydrationDone;
      await expect(exit).resolves.toBe(true);
      expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);
      expect(getInvokeCalls('save_workspace_checkpoint').length).toBe(0);
      expect(getLayerPngMock).not.toHaveBeenCalled();
      expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('short-circuit-clean-file');
    } finally {
      delete exportWindow.__loadLayerImages;
    }
  });

  it('skips background desktop autosave without preparing snapshot during active floating selection or transform', async () => {
    const prepareMock = vi.fn(async () => undefined);
    const getLayerPngMock = vi
      .fn()
      .mockResolvedValue({ bytes: makeFakePngBytes(0x81), source: 'gpu' });
    const exportWindow = window as ExportWindow;
    exportWindow.__prepareCanvasSnapshot = prepareMock;
    exportWindow.__getLayerImagePng = getLayerPngMock;

    seedSingleRasterDocument({ width: 512, height: 512, isDirty: true });
    markLayerContentChanged('layer_1');

    // Active transform toolbar session must skip background autosave quietly.
    useTransformToolbarStore.setState({ isActive: true });
    await expect(useFileStore.getState().runAutoSaveTick('idle', false)).resolves.toBe(false);
    expect(prepareMock).not.toHaveBeenCalled();
    expect(getLayerPngMock).not.toHaveBeenCalled();
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);
    expect(useFileStore.getState().error).toBeNull();
    useTransformToolbarStore.getState().reset();

    // Active floating selection session must also skip background autosave quietly.
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 4;
    floatingCanvas.height = 4;
    upsertFloatingSelectionSession({
      layerId: 'layer_1',
      ownerTool: 'transform',
      sourceBounds: { x: 0, y: 0, width: 4, height: 4 },
      mask: new ImageData(4, 4),
      floatingCanvas,
      offsetX: 0,
      offsetY: 0,
      canvasWidth: 512,
      canvasHeight: 512,
      revision: 1,
    });
    await expect(useFileStore.getState().runAutoSaveTick('idle', false)).resolves.toBe(false);
    expect(prepareMock).not.toHaveBeenCalled();
    expect(getLayerPngMock).not.toHaveBeenCalled();
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);
    expect(useFileStore.getState().error).toBeNull();
    clearFloatingSelectionSession();
  });

  it('aborts background desktop autosave quietly on mid-readback mutation without caching torn pixels or interrupting stroke', async () => {
    const prepareMock = vi.fn(async () => undefined);
    const tornPng = makeFakePngBytes(0x90);
    const freshPng = makeFakePngBytes(0x91);
    let releaseReadback!: (value: { bytes: Uint8Array; source: 'gpu' }) => void;
    let markReadbackStarted!: () => void;
    const readbackStarted = new Promise<void>((resolve) => {
      markReadbackStarted = resolve;
    });
    const getLayerPngMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ bytes: Uint8Array; source: 'gpu' }>((resolve) => {
            releaseReadback = resolve;
            markReadbackStarted();
          })
      )
      .mockResolvedValueOnce({ bytes: freshPng, source: 'gpu' });

    const exportWindow = window as ExportWindow;
    exportWindow.__prepareCanvasSnapshot = prepareMock;
    exportWindow.__getLayerImagePng = getLayerPngMock;

    seedSingleRasterDocument({ width: 512, height: 512, isDirty: true });
    markLayerContentChanged('layer_1');

    const bgSavePromise = useFileStore.getState().runAutoSaveTick('idle', false);
    await readbackStarted;

    // Simulate user painting mid-readback (bumps layer content version).
    markLayerContentChanged('layer_1');
    releaseReadback({ bytes: tornPng, source: 'gpu' });

    // Background autosave aborts quietly without calling prepareCanvasSnapshot or setting error.
    await expect(bgSavePromise).resolves.toBe(false);
    expect(prepareMock).not.toHaveBeenCalled();
    expect(useFileStore.getState().error).toBeNull();
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(0);

    // Subsequent exit save must NOT reuse tornPng from cache; it must re-read freshPng.
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(getLayerPngMock).toHaveBeenCalledTimes(2);
    const rawCalls = getInvokeCalls('save_workspace_checkpoint_raw');
    expect(rawCalls.length).toBe(1);
    expect(Array.from(decodeWorkspaceRawFrame(rawCalls[0]?.[1] as Uint8Array).blobs)).toEqual(
      Array.from(freshPng)
    );
  });

  it('does not short-circuit clean file exit when Ctrl+S reports workspaceSynced: false', async () => {
    dialogMocks.save.mockResolvedValue('C:/work/unsynced-ws.ora');
    const freshPng = makeFakePngBytes(0x9a);
    const getLayerPngMock = vi.fn().mockResolvedValue({ bytes: freshPng, source: 'gpu' });
    const exportWindow = window as ExportWindow;
    exportWindow.__getLayerImagePng = getLayerPngMock;
    exportWindow.__getLayerImageDataRaw = vi
      .fn()
      .mockResolvedValue(new ImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1));

    seedSingleRasterDocument({ width: 1, height: 1, isDirty: true });
    markLayerContentChanged('layer_1');

    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === 'save_project_v2_raw') {
        return {
          success: true,
          path: 'C:/work/unsynced-ws.ora',
          workspaceSynced: false,
        };
      }
      if (cmd === 'save_workspace_checkpoint_raw') {
        const decoded = decodeWorkspaceRawFrame(payload as Uint8Array);
        return {
          checkpointId: 'ws_checkpoint_after_unsynced',
          workspaceDbPath: 'C:/Users/test/AppData/Roaming/com.sutu/workspaces/current/workspace.db',
          recoverable: decoded.header.clearRecoverable !== true,
        };
      }
      if (cmd === 'delete_file_if_exists') return null;
      return null;
    });

    await expect(useFileStore.getState().save(false)).resolves.toBe(true);
    expect(useDocumentStore.getState().isDirty).toBe(false);

    expect(useFileStore.getState().error).toBeTruthy();
    // Exit must NOT short-circuit because workspace.db sync failed during Ctrl+S.
    await expect(useFileStore.getState().runAutoSaveTick('beforeunload', true)).resolves.toBe(true);
    expect(getInvokeCalls('save_workspace_checkpoint_raw').length).toBe(1);
    expect(getLayerPngMock).toHaveBeenCalledTimes(1);
    expect(getLastDesktopWorkspaceSaveMetrics()?.transport).toBe('raw');
  });

  it('does not rewrite autosave-session.json when lastSavedPath and hasUnsavedTemp are unchanged', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        lastSavedPath: 'C:/work/project.psd',
        hasUnsavedTemp: false,
      })
    );
    useDocumentStore.setState({
      isDirty: true,
      filePath: 'C:/work/project.psd',
      fileFormat: 'psd',
      layers: [],
    });

    await expect(useFileStore.getState().runAutoSaveTick('idle')).resolves.toBe(true);
    expect(fsMocks.mkdir).not.toHaveBeenCalled();
    expect(fsMocks.writeTextFile).not.toHaveBeenCalled();
  });

  it('keeps PNG views in the recovery buffer and rejects malformed frames', () => {
    const frame = recoveryFrame('checkpoint', null, null);
    const payload = readWorkspaceRecoveryFrame(frame);
    const png = payload?.project.layers[0]?.layerPngBytes as Uint8Array;
    expect(png.buffer).toBe(frame);
    expect(png).toEqual(makeFakePngBytes(42));
    expect(() => readWorkspaceRecoveryFrame(frame.slice(0, -1))).toThrow(/Truncated/);
    expect(() => readWorkspaceRecoveryFrame(frame.slice(0, 13))).toThrow(/header/);
    new DataView(frame).setUint32(4, 999, true);
    expect(() => readWorkspaceRecoveryFrame(frame)).toThrow(/version/);
    expect(readWorkspaceRecoveryFrame(null)).toBeNull();
  });

  it('restores desktop workspace recovery even when startup toggle is disabled', async () => {
    const loader = mockRecoveryLoader();
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        openLastFileOnStartup: false,
      },
    }));

    coreMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'load_workspace_recovery') {
        return recoveryFrame('ws_checkpoint_restore', null, null);
      }
      if (cmd === 'list_workspace_checkpoints') return [];
      if (cmd === 'load_workspace_checkpoint') return null;
      if (cmd === 'report_benchmark') return null;
      return null;
    });

    const restored = await useFileStore.getState().restoreOnStartup();

    expect(restored).toBe(true);
    expect(getInvokeCalls('load_workspace_recovery').length).toBe(1);
    expect(loader).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'layer_1', pngBytes: makeFakePngBytes(42) })],
      undefined
    );
    expect(useDocumentStore.getState().width).toBe(800);
    expect(useDocumentStore.getState().height).toBe(600);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });
  it('restores desktop workspace recovery first and keeps unsynced edits dirty', async () => {
    mockRecoveryLoader();
    coreMocks.invoke.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'load_workspace_recovery') {
        return recoveryFrame('ws_checkpoint_restore', 'C:/work/recovered.psd', 'psd');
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
    const loader = mockRecoveryLoader();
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
        return recoveryFrame('ws_checkpoint_listed', 'C:/work/listed.ora', 'ora');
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
    expect(loader).toHaveBeenCalledOnce();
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
