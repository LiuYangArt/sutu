import { invoke, getRuntimeAdapterKind, writeFile } from '@/platform/adapter';
import { saveProjectToBytes } from '@/platform/formats/service';
import type {
  LayerDataV2,
  LayerImageLoadPayload,
  ProjectDataV2,
  ProjectFormat,
} from '@/platform/formats/types';
import { toUint8Array } from '@/platform/formats/types';
import { useDocumentStore, type FileFormat, type Layer } from '@/stores/document';
import { resetCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import { encodeCanvasToPngBytes } from '@/utils/pngEncode';
import { compressLz4PrependSize } from '@/utils/lz4';
import { useViewportStore } from '@/stores/viewport';
import {
  ensureRequiredBytes,
  layerDataV2ToLayer,
  layerToLayerDataV2,
  layerV2ToLoadImagePayload,
} from '@/stores/fileStoreUtils';
import {
  getCanvasFlattenedImageBytes,
  getCanvasLayerBitmapRevision,
  getCanvasLayerImageBytes,
  getCanvasLayerTileRgbaPayloads,
  getCanvasThumbnailBytes,
} from '@/stores/fileCanvasExport';
import type {
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
} from '@/artboard/types';
import { bytesToBase64 } from '@/artboard/utils';

interface SaveProjectResult {
  success: boolean;
  error?: string;
}

const ARTBOARD_THUMBNAIL_SIZE = 256;

async function encodeCompositePreviewBytes(args: {
  compositeCanvas: HTMLCanvasElement;
  includeThumbnail: boolean;
  includeFlattenedImage: boolean;
}): Promise<{
  thumbnailPngBytes: number[] | undefined;
  flattenedPngBytes: number[] | undefined;
}> {
  const thumbnailCanvas = document.createElement('canvas');
  thumbnailCanvas.width = ARTBOARD_THUMBNAIL_SIZE;
  thumbnailCanvas.height = ARTBOARD_THUMBNAIL_SIZE;
  const thumbnailContext = thumbnailCanvas.getContext('2d');
  if (!thumbnailContext) {
    throw new Error('[artboard] Missing thumbnail canvas context');
  }
  const scale = Math.min(
    ARTBOARD_THUMBNAIL_SIZE / args.compositeCanvas.width,
    ARTBOARD_THUMBNAIL_SIZE / args.compositeCanvas.height
  );
  const width = args.compositeCanvas.width * scale;
  const height = args.compositeCanvas.height * scale;
  thumbnailContext.drawImage(
    args.compositeCanvas,
    (ARTBOARD_THUMBNAIL_SIZE - width) / 2,
    (ARTBOARD_THUMBNAIL_SIZE - height) / 2,
    width,
    height
  );
  const [thumbnailBytes, flattenedBytes] = await Promise.all([
    args.includeThumbnail ? encodeCanvasToPngBytes(thumbnailCanvas) : Promise.resolve(undefined),
    args.includeFlattenedImage
      ? encodeCanvasToPngBytes(args.compositeCanvas)
      : Promise.resolve(undefined),
  ]);
  return {
    thumbnailPngBytes: thumbnailBytes ? Array.from(thumbnailBytes) : undefined,
    flattenedPngBytes: flattenedBytes ? Array.from(flattenedBytes) : undefined,
  };
}

interface LoadDocumentOptions {
  filePath: string | null;
  fileFormat: FileFormat | null;
  markDirty?: boolean;
  centerOnLoad?: boolean;
}

interface CanvasLoadingShellOptions {
  width: number;
  height: number;
  dpi: number;
  filePath: string | null;
  fileFormat: FileFormat | null;
  centerOnLoad?: boolean;
  metadata?: ProjectDataV2['metadata'];
}

interface HydrateProjectLayerImagesOptions {
  shouldContinue?: () => boolean;
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}

type HydrateProjectLayerImagesResult = 'loaded' | 'skipped';

type WindowLayerImageLoader = (
  layers: LayerImageLoadPayload[],
  benchmarkSessionId?: string
) => Promise<void>;

const WAIT_FOR_LAYER_IMAGE_LOADER_READY_TIMEOUT_MS = 4_000;
const LAYER_IMAGE_LOADER_READY_EVENT = 'sutu:layer-image-loader-ready';
const LOADING_SHELL_LAYER_ID = '__artboard_loading_shell__';

function mapLayersToSelection(layers: Layer[]): {
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layerSelectionAnchorId: string | null;
} {
  const activeLayerId = layers[layers.length - 1]?.id ?? null;
  return {
    activeLayerId,
    selectedLayerIds: activeLayerId ? [activeLayerId] : [],
    layerSelectionAnchorId: activeLayerId,
  };
}

function createLoadingShellLayer(): Layer {
  return {
    id: LOADING_SHELL_LAYER_ID,
    name: 'Loading',
    type: 'raster',
    visible: true,
    locked: true,
    opacity: 100,
    blendMode: 'normal',
  };
}

function requestFitOnLoadIfNeeded(width: number, height: number, centerOnLoad?: boolean): void {
  if (centerOnLoad === false) {
    return;
  }
  useViewportStore.getState().requestFitOnNextLayoutIfNeeded(width, height);
}

function shouldContinueHydration(options?: HydrateProjectLayerImagesOptions): boolean {
  return options?.shouldContinue ? options.shouldContinue() : true;
}

async function prepareCanvasSnapshotIfNeeded(): Promise<void> {
  const win = window as Window & {
    __prepareCanvasSnapshot?: () => Promise<void>;
  };
  await win.__prepareCanvasSnapshot?.();
}

async function waitForLayerImageLoader(
  options?: HydrateProjectLayerImagesOptions
): Promise<WindowLayerImageLoader> {
  const win = window as Window & {
    __loadLayerImages?: WindowLayerImageLoader;
  };
  let loadLayerImages = win.__loadLayerImages;
  if (loadLayerImages) {
    return loadLayerImages;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    let timeoutId: number | null = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener(LAYER_IMAGE_LOADER_READY_EVENT, handleReady);
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
    };

    const resolveReady = () => {
      cleanup();
      resolve();
    };

    const handleReady = () => {
      if (typeof win.__loadLayerImages === 'function') {
        resolveReady();
      }
    };

    timeoutId = window.setTimeout(resolveReady, WAIT_FOR_LAYER_IMAGE_LOADER_READY_TIMEOUT_MS);
    window.addEventListener(LAYER_IMAGE_LOADER_READY_EVENT, handleReady);

    const poll = () => {
      if (settled) {
        return;
      }
      if (!shouldContinueHydration(options) || typeof win.__loadLayerImages === 'function') {
        resolveReady();
        return;
      }
      requestAnimationFrame(poll);
    };

    requestAnimationFrame(poll);
  });

  loadLayerImages = win.__loadLayerImages;
  if (!loadLayerImages) {
    throw new Error('[artboard] Canvas layer loader unavailable while restoring project snapshot');
  }
  return loadLayerImages;
}

export async function buildCurrentProjectSnapshot(options?: {
  includeThumbnail?: boolean;
  includeFlattenedImage?: boolean;
  includeLayerPngBytes?: boolean;
  flattenedCompositeCanvas?: HTMLCanvasElement;
  previousSnapshot?: ProjectDataV2;
  previousLayerBitmapRevisions?: Record<string, number | null>;
}): Promise<ProjectDataV2> {
  await prepareCanvasSnapshotIfNeeded();
  const docStore = useDocumentStore.getState();
  const includeLayerPngBytes = options?.includeLayerPngBytes ?? true;
  const layers = await Promise.all(
    docStore.layers.map(async (layer) => {
      if (layer.type !== 'raster' || !includeLayerPngBytes) {
        return layerToLayerDataV2(layer, undefined);
      }
      const currentRevision = getCanvasLayerBitmapRevision(layer.id);
      const previousLayer = options?.previousSnapshot?.layers.find(
        (candidate) => candidate.id === layer.id
      );
      const previousRevision = options?.previousLayerBitmapRevisions?.[layer.id] ?? null;
      const previousBytes = previousLayer ? toUint8Array(previousLayer.layerPngBytes) : undefined;
      if (
        currentRevision !== null &&
        previousRevision === currentRevision &&
        previousBytes &&
        previousBytes.length > 0
      ) {
        return layerToLayerDataV2(layer, Array.from(previousBytes));
      }
      const layerBytes = await getCanvasLayerImageBytes(layer.id);
      return layerToLayerDataV2(layer, layerBytes);
    })
  );

  const includeThumbnail = options?.includeThumbnail ?? true;
  const includeFlattenedImage = options?.includeFlattenedImage ?? false;
  let thumbnailPngBytes: number[] | undefined;
  let flattenedPngBytes: number[] | undefined;
  if (options?.flattenedCompositeCanvas) {
    ({ thumbnailPngBytes, flattenedPngBytes } = await encodeCompositePreviewBytes({
      compositeCanvas: options.flattenedCompositeCanvas,
      includeThumbnail,
      includeFlattenedImage,
    }));
  } else {
    [thumbnailPngBytes, flattenedPngBytes] = await Promise.all([
      includeThumbnail ? getCanvasThumbnailBytes() : Promise.resolve(undefined),
      includeFlattenedImage ? getCanvasFlattenedImageBytes() : Promise.resolve(undefined),
    ]);
  }

  if (includeThumbnail) {
    ensureRequiredBytes(thumbnailPngBytes, '[artboard] Missing thumbnail bytes');
  }
  if (includeFlattenedImage) {
    ensureRequiredBytes(flattenedPngBytes, '[artboard] Missing flattened image bytes');
  }

  return {
    width: docStore.width,
    height: docStore.height,
    dpi: docStore.dpi,
    metadata: docStore.metadata,
    layers,
    thumbnailPngBytes,
    flattenedPngBytes,
  };
}

export async function buildCurrentProjectDirtyTilePayloadSnapshot(
  dirtyTilesByLayer: ArtboardManagedDirtyTileSnapshot
): Promise<ArtboardManagedDirtyTilePayloadSnapshot> {
  await prepareCanvasSnapshotIfNeeded();
  const entries = await Promise.all(
    Object.entries(dirtyTilesByLayer).map(async ([layerId, tiles]) => {
      if (tiles.length === 0) {
        return null;
      }
      const payloads = await getCanvasLayerTileRgbaPayloads(layerId, tiles);
      if (payloads.length === 0) {
        return null;
      }
      return [
        layerId,
        payloads.map((payload) => {
          if (payload.rgbaCodec) {
            return payload;
          }
          const rawBytes = Uint8Array.from(payload.rgbaBytes ?? []);
          const compressedBytes = compressLz4PrependSize(rawBytes);
          const transportBytes = compressedBytes ?? rawBytes;
          return {
            ...payload,
            rgbaBytes: undefined,
            rgbaBase64: bytesToBase64(transportBytes),
            rgbaByteLength: transportBytes.length,
            rgbaCodec: compressedBytes ? 'raw_rgba_lz4' : 'raw_rgba',
          };
        }),
      ] as const;
    })
  );

  return Object.fromEntries(
    entries.filter(
      (entry): entry is readonly [string, ArtboardManagedDirtyTilePayloadSnapshot[string]] =>
        entry !== null
    )
  );
}

export function mountCanvasLoadingShellIntoDocument(options: CanvasLoadingShellOptions): void {
  resetCanvasDirtyTiles();
  const shellLayer = createLoadingShellLayer();
  useDocumentStore.setState({
    width: options.width,
    height: options.height,
    dpi: options.dpi,
    metadata: { documentKind: options.metadata?.documentKind ?? 'canvas' },
    layers: [shellLayer],
    activeLayerId: shellLayer.id,
    selectedLayerIds: [shellLayer.id],
    layerSelectionAnchorId: shellLayer.id,
    filePath: options.filePath,
    fileFormat: options.fileFormat,
    isDirty: false,
  });

  requestFitOnLoadIfNeeded(options.width, options.height, options.centerOnLoad);
}

export function mountProjectShellIntoDocument(
  projectData: ProjectDataV2,
  options: LoadDocumentOptions
): void {
  resetCanvasDirtyTiles();
  const loadedLayers = projectData.layers.map(layerDataV2ToLayer);
  const selectionState = mapLayersToSelection(loadedLayers);
  useDocumentStore.setState({
    width: projectData.width,
    height: projectData.height,
    dpi: projectData.dpi,
    metadata: { documentKind: projectData.metadata?.documentKind ?? 'canvas' },
    layers: loadedLayers,
    activeLayerId: selectionState.activeLayerId,
    selectedLayerIds: selectionState.selectedLayerIds,
    layerSelectionAnchorId: selectionState.layerSelectionAnchorId,
    filePath: options.filePath,
    fileFormat: options.fileFormat,
    isDirty: options.markDirty ?? false,
  });

  requestFitOnLoadIfNeeded(projectData.width, projectData.height, options.centerOnLoad);
}

export async function hydrateProjectLayerImages(
  projectData: ProjectDataV2,
  options?: HydrateProjectLayerImagesOptions
): Promise<HydrateProjectLayerImagesResult> {
  if (!shouldContinueHydration(options)) {
    return 'skipped';
  }

  const loadLayerImages = await waitForLayerImageLoader(options);

  if (!shouldContinueHydration(options)) {
    return 'skipped';
  }

  await loadLayerImages(
    options?.layerImagePayloads ?? projectData.layers.map(layerV2ToLoadImagePayload),
    options?.benchmarkSessionId ?? projectData.benchmark?.sessionId
  );
  return shouldContinueHydration(options) ? 'loaded' : 'skipped';
}

export async function loadProjectSnapshotIntoDocument(
  projectData: ProjectDataV2,
  options: LoadDocumentOptions & {
    layerImagePayloads?: LayerImageLoadPayload[];
    benchmarkSessionId?: string;
  }
): Promise<void> {
  mountProjectShellIntoDocument(projectData, options);
  await hydrateProjectLayerImages(projectData, {
    layerImagePayloads: options.layerImagePayloads,
    benchmarkSessionId: options.benchmarkSessionId,
  });
}

export async function loadProjectSnapshotFromDesktopPath(path: string): Promise<ProjectDataV2> {
  return await invoke<ProjectDataV2>('load_project_v2', { path });
}

export async function saveProjectSnapshotToTarget(args: {
  targetPath: string;
  targetFormat: Extract<FileFormat, 'ora' | 'psd'>;
  projectData?: ProjectDataV2;
  updateDocumentPath?: boolean;
  markDocumentClean?: boolean;
}): Promise<void> {
  const runtime = getRuntimeAdapterKind();
  const payload =
    args.projectData ??
    (await buildCurrentProjectSnapshot({
      includeThumbnail: args.targetFormat === 'ora',
      includeFlattenedImage: args.targetFormat === 'psd',
    }));

  if (runtime === 'tauri') {
    const result = await invoke<SaveProjectResult>('save_project_v2', {
      path: args.targetPath,
      format: args.targetFormat,
      project: payload,
    });
    if (!result.success) {
      throw new Error(result.error ?? '[artboard] Failed to save project');
    }
  } else {
    const bytes = await saveProjectToBytes(args.targetFormat as ProjectFormat, payload);
    await writeFile(args.targetPath, bytes);
  }

  if (args.updateDocumentPath || args.markDocumentClean) {
    const documentState = useDocumentStore.getState();
    if (args.updateDocumentPath) {
      documentState.setFilePath(args.targetPath, args.targetFormat);
    }
    if (args.markDocumentClean) {
      documentState.setDirty(false);
    }
  }
}

function generateLayerId(): string {
  return `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => {
      if (value) {
        resolve(value);
        return;
      }
      reject(new Error('[artboard] Failed to encode PNG blob'));
    }, 'image/png');
  });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return Array.from(bytes);
}

function createCanvasElement(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

async function createThumbnailBytes(sourceCanvas: HTMLCanvasElement): Promise<number[]> {
  const maxSize = 256;
  const ratio = Math.min(maxSize / sourceCanvas.width, maxSize / sourceCanvas.height, 1);
  const canvas = createCanvasElement(
    Math.max(1, Math.round(sourceCanvas.width * ratio)),
    Math.max(1, Math.round(sourceCanvas.height * ratio))
  );
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('[artboard] Failed to create thumbnail context');
  }
  context.drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);
  return await canvasToPngBytes(canvas);
}

function applyBackground(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillColor?: string
): void {
  context.clearRect(0, 0, width, height);
  if (!fillColor) {
    return;
  }
  context.fillStyle = fillColor;
  context.fillRect(0, 0, width, height);
}

export async function createBlankProjectSnapshot(args: {
  width: number;
  height: number;
  dpi: number;
  fillColor?: string;
  metadata?: ProjectDataV2['metadata'];
}): Promise<ProjectDataV2> {
  const width = Math.max(1, Math.round(args.width));
  const height = Math.max(1, Math.round(args.height));
  const canvas = createCanvasElement(width, height);
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('[artboard] Failed to create canvas context');
  }
  applyBackground(context, width, height, args.fillColor);
  const layerPngBytes = await canvasToPngBytes(canvas);
  const thumbnailPngBytes = await createThumbnailBytes(canvas);
  const rasterLayer: LayerDataV2 = {
    id: generateLayerId(),
    name: args.fillColor ? 'Background' : 'Layer 1',
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: 'normal',
    isBackground: !!args.fillColor,
    offsetX: 0,
    offsetY: 0,
    layerPngBytes,
  };

  return {
    width,
    height,
    dpi: Math.max(1, Math.round(args.dpi)),
    metadata: { documentKind: args.metadata?.documentKind ?? 'canvas' },
    layers: [rasterLayer],
    thumbnailPngBytes,
    flattenedPngBytes: Array.from(layerPngBytes),
  };
}

export function getSnapshotDimensions(snapshot: ProjectDataV2): {
  width: number;
  height: number;
  dpi: number;
} {
  return {
    width: Math.max(1, Math.round(snapshot.width)),
    height: Math.max(1, Math.round(snapshot.height)),
    dpi: Math.max(1, Math.round(snapshot.dpi)),
  };
}

export function cloneProjectSnapshot(snapshot: ProjectDataV2): ProjectDataV2 {
  return {
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
    metadata: snapshot.metadata ? { ...snapshot.metadata } : undefined,
    layers: snapshot.layers.map((layer) => ({
      ...layer,
      layerPngBytes: layer.layerPngBytes
        ? Array.from(toUint8Array(layer.layerPngBytes) ?? [])
        : undefined,
    })),
    thumbnailPngBytes: snapshot.thumbnailPngBytes
      ? Array.from(toUint8Array(snapshot.thumbnailPngBytes) ?? [])
      : undefined,
    flattenedPngBytes: snapshot.flattenedPngBytes
      ? Array.from(toUint8Array(snapshot.flattenedPngBytes) ?? [])
      : undefined,
    legacyFlattenedImageBase64: snapshot.legacyFlattenedImageBase64,
    legacyThumbnailBase64: snapshot.legacyThumbnailBase64,
    benchmark: snapshot.benchmark ? { ...snapshot.benchmark } : undefined,
  };
}
