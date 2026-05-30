import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDataV2 } from '@/platform/formats/types';

const adapterMocks = vi.hoisted(() => ({
  getRuntimeAdapterKind: vi.fn(),
  invoke: vi.fn(),
  save: vi.fn(),
  open: vi.fn(),
  tempDir: vi.fn(),
  join: vi.fn(),
  writeFile: vi.fn(),
  exists: vi.fn(),
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
  mkdir: vi.fn(),
}));

const formatsMocks = vi.hoisted(() => ({
  pickWebProjectFiles: vi.fn(),
  loadProjectFromFile: vi.fn(),
  saveProjectToBytes: vi.fn(),
}));

vi.mock('@/platform/adapter', () => ({
  getRuntimeAdapterKind: adapterMocks.getRuntimeAdapterKind,
  invoke: adapterMocks.invoke,
  save: adapterMocks.save,
  open: adapterMocks.open,
  tempDir: adapterMocks.tempDir,
  join: adapterMocks.join,
  writeFile: adapterMocks.writeFile,
  BaseDirectory: { AppConfig: 'AppConfig' },
  exists: adapterMocks.exists,
  readTextFile: adapterMocks.readTextFile,
  writeTextFile: adapterMocks.writeTextFile,
  mkdir: adapterMocks.mkdir,
}));

vi.mock('@/platform/formats/service', () => ({
  pickWebProjectFiles: formatsMocks.pickWebProjectFiles,
  loadProjectFromFile: formatsMocks.loadProjectFromFile,
  saveProjectToBytes: formatsMocks.saveProjectToBytes,
}));

import { useDocumentStore } from '../document';
import { useFileStore } from '../file';
import { useSettingsStore } from '../settings';
import { useViewportStore } from '../viewport';

type ExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
  __loadLayerImages?: (layers: unknown[], benchmarkSessionId?: string) => Promise<void>;
};

function createLoadedProject(): ProjectDataV2 {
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
        isBackground: true,
        offsetX: 3,
        offsetY: 4,
        rasterPayload: {
          rgbaBytes: [1, 2, 3, 4],
          rgbaWidth: 1,
          rgbaHeight: 1,
          rgbaCodec: 'raw_rgba_lz4',
          offsetX: 3,
          offsetY: 4,
        },
      },
    ],
    flattenedPngBytes: [5, 6, 7],
    thumbnailPngBytes: [8, 9, 10],
  };
}

describe('file store web formats integration', () => {
  let getThumbnailBytesMock: ReturnType<typeof vi.fn>;
  let getFlattenedImageBytesMock: ReturnType<typeof vi.fn>;
  let getLayerImageBytesMock: ReturnType<typeof vi.fn>;
  let loadLayerImagesMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    adapterMocks.getRuntimeAdapterKind.mockReset();
    adapterMocks.invoke.mockReset();
    adapterMocks.save.mockReset();
    adapterMocks.open.mockReset();
    adapterMocks.tempDir.mockReset();
    adapterMocks.join.mockReset();
    adapterMocks.writeFile.mockReset();
    adapterMocks.exists.mockReset();
    adapterMocks.readTextFile.mockReset();
    adapterMocks.writeTextFile.mockReset();
    adapterMocks.mkdir.mockReset();

    formatsMocks.pickWebProjectFiles.mockReset();
    formatsMocks.loadProjectFromFile.mockReset();
    formatsMocks.saveProjectToBytes.mockReset();

    adapterMocks.getRuntimeAdapterKind.mockReturnValue('web');
    adapterMocks.save.mockResolvedValue('downloads/web-project');
    adapterMocks.writeFile.mockResolvedValue(undefined);
    adapterMocks.invoke.mockResolvedValue(undefined);
    adapterMocks.tempDir.mockResolvedValue('temp/');
    adapterMocks.join.mockImplementation(
      (left: string, right: string) => `${left.replace(/\/+$/, '')}/${right}`
    );
    adapterMocks.exists.mockResolvedValue(false);
    adapterMocks.readTextFile.mockResolvedValue('{}');
    adapterMocks.writeTextFile.mockResolvedValue(undefined);
    adapterMocks.mkdir.mockResolvedValue(undefined);

    formatsMocks.pickWebProjectFiles.mockResolvedValue([]);
    formatsMocks.saveProjectToBytes.mockResolvedValue(Uint8Array.from([9, 8, 7]));

    if (!window.requestAnimationFrame) {
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof window.requestAnimationFrame;
    }

    getThumbnailBytesMock = vi.fn().mockResolvedValue([1, 2, 3]);
    getFlattenedImageBytesMock = vi.fn().mockResolvedValue([4, 5, 6]);
    getLayerImageBytesMock = vi.fn().mockResolvedValue([11, 12, 13]);
    loadLayerImagesMock = vi.fn().mockResolvedValue(undefined);

    const exportWindow = window as ExportWindow;
    exportWindow.__getThumbnailBytes = getThumbnailBytesMock as () => Promise<number[] | undefined>;
    exportWindow.__getFlattenedImageBytes = getFlattenedImageBytesMock as () => Promise<
      number[] | undefined
    >;
    exportWindow.__getLayerImageBytes = getLayerImageBytesMock as (
      layerId: string
    ) => Promise<number[] | undefined>;
    exportWindow.__loadLayerImages = loadLayerImagesMock as (
      layers: unknown[],
      benchmarkSessionId?: string
    ) => Promise<void>;

    useFileStore.setState({ isSaving: false, isLoading: false, error: null });
    useDocumentStore.getState().reset();
    useViewportStore.getState().clearPendingCenterOnNextLayout();
    useDocumentStore.setState({
      width: 1200,
      height: 800,
      dpi: 72,
      layers: [],
      activeLayerId: null,
      selectedLayerIds: [],
      layerSelectionAnchorId: null,
      filePath: null,
      fileFormat: null,
      isDirty: false,
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        openLastFileOnStartup: true,
        recentFiles: [],
      },
    }));
  });

  it('waits for the canvas layer loader before restoring image bytes', async () => {
    const exportWindow = window as ExportWindow;
    delete exportWindow.__loadLayerImages;
    const inputFile = new File([new Uint8Array([1, 2, 3])], 'sample.ora');
    const project = createLoadedProject();
    formatsMocks.pickWebProjectFiles.mockResolvedValue([inputFile]);
    formatsMocks.loadProjectFromFile.mockResolvedValue(project);

    const openedPromise = useFileStore.getState().open();
    await Promise.resolve();
    exportWindow.__loadLayerImages = loadLayerImagesMock as (
      layers: unknown[],
      benchmarkSessionId?: string
    ) => Promise<void>;
    window.dispatchEvent(new Event('sutu:layer-image-loader-ready'));

    await expect(openedPromise).resolves.toBe(true);
    expect(loadLayerImagesMock).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'layer_1',
          rgbaBytes: [1, 2, 3, 4],
          rgbaCodec: 'raw_rgba_lz4',
        }),
      ],
      undefined
    );
  });

  it('opens PSD or ORA files through the web formats service instead of Tauri invoke', async () => {
    const inputFile = new File([new Uint8Array([1, 2, 3])], 'sample.ora');
    const project = createLoadedProject();
    formatsMocks.pickWebProjectFiles.mockResolvedValue([inputFile]);
    formatsMocks.loadProjectFromFile.mockResolvedValue(project);

    const opened = await useFileStore.getState().open();

    expect(opened).toBe(true);
    expect(formatsMocks.pickWebProjectFiles).toHaveBeenCalledTimes(1);
    expect(formatsMocks.loadProjectFromFile).toHaveBeenCalledWith(inputFile);
    expect(adapterMocks.invoke).not.toHaveBeenCalled();
    expect(useDocumentStore.getState()).toMatchObject({
      width: project.width,
      height: project.height,
      dpi: project.dpi,
      filePath: 'sample.ora',
      fileFormat: 'ora',
      isDirty: false,
    });
    expect(loadLayerImagesMock).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'layer_1',
          rgbaBytes: [1, 2, 3, 4],
          rgbaWidth: 1,
          rgbaHeight: 1,
          rgbaCodec: 'raw_rgba_lz4',
          offsetX: 3,
          offsetY: 4,
        }),
      ],
      undefined
    );
    expect(useSettingsStore.getState().general.recentFiles).toEqual([]);
    expect(useViewportStore.getState().pendingCenteringMode).toBe('fit-if-needed');
  });

  it('keeps the open progress visible until layer rendering completes', async () => {
    const inputFile = new File([new Uint8Array([1, 2, 3])], 'sample.psd');
    const project = createLoadedProject();
    let finishLayerLoad!: () => void;
    loadLayerImagesMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishLayerLoad = resolve;
        })
    );
    formatsMocks.pickWebProjectFiles.mockResolvedValue([inputFile]);
    formatsMocks.loadProjectFromFile.mockResolvedValue(project);

    const openedPromise = useFileStore.getState().open();
    await vi.waitFor(() => {
      expect(useFileStore.getState().loadingPhase).toBe('rendering');
    });
    expect(useFileStore.getState().isLoading).toBe(true);

    finishLayerLoad();
    await expect(openedPromise).resolves.toBe(true);
    expect(useFileStore.getState().isLoading).toBe(false);
    expect(useFileStore.getState().loadingPhase).toBeNull();
  });

  it('saves web documents through wasm bytes and writeFile without calling save_project_v2', async () => {
    useDocumentStore.setState({
      width: 1024,
      height: 768,
      dpi: 144,
      layers: [
        {
          id: 'layer_1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: false,
        },
      ],
      activeLayerId: 'layer_1',
      selectedLayerIds: ['layer_1'],
      layerSelectionAnchorId: 'layer_1',
      filePath: null,
      fileFormat: null,
      isDirty: true,
    });

    const saved = await useFileStore.getState().save(false);

    expect(saved).toBe(true);
    expect(adapterMocks.save).toHaveBeenCalledTimes(1);
    expect(formatsMocks.saveProjectToBytes).toHaveBeenCalledTimes(1);
    expect(adapterMocks.invoke).not.toHaveBeenCalled();
    expect(adapterMocks.writeFile).toHaveBeenCalledWith(
      'downloads/web-project.psd',
      Uint8Array.from([9, 8, 7])
    );

    const project = formatsMocks.saveProjectToBytes.mock.calls[0]?.[1] as ProjectDataV2;
    expect(formatsMocks.saveProjectToBytes.mock.calls[0]?.[0]).toBe('psd');
    expect(project).toMatchObject({
      width: 1024,
      height: 768,
      dpi: 144,
      layers: [
        expect.objectContaining({
          id: 'layer_1',
          opacity: 1,
          layerPngBytes: [11, 12, 13],
        }),
      ],
      flattenedPngBytes: [4, 5, 6],
    });
    expect(project.thumbnailPngBytes).toBeUndefined();
    expect(getFlattenedImageBytesMock).toHaveBeenCalledTimes(1);
    expect(getThumbnailBytesMock).not.toHaveBeenCalled();
    expect(useDocumentStore.getState()).toMatchObject({
      filePath: 'downloads/web-project.psd',
      fileFormat: 'psd',
      isDirty: false,
    });
  });
});
