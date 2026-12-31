import type {
  ArtboardManagedDirtyTileCoord,
  ArtboardManagedDirtyTileRasterPayload,
} from '@/artboard/types';
import type { LayerImageLoadPayload } from '@/platform/formats/types';

export interface CanvasLayerPngTiming {
  gpuReadbackMs: number;
  imageBitmapMs: number;
  pngEncodeMs: number;
  allocatedTileCount: number;
}

/**
 * A layer PNG read from the mounted canvas. `gpu`: read from the GPU layer textures, the
 * source layer content versions track. `cpu`: the CPU fallback canvas.
 */
export interface CanvasLayerPng {
  bytes: Uint8Array;
  source: 'gpu' | 'cpu';
  timing?: CanvasLayerPngTiming;
}

type LayerImageLoader = (
  layers: LayerImageLoadPayload[],
  benchmarkSessionId?: string
) => Promise<void>;

type CanvasExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageDataRaw?: () => Promise<ImageData | null>;
  __getFlattenedImageDisplayCanvas?: () => Promise<HTMLCanvasElement | undefined>;
  __getLayerImageBytes?: (layerId: string, purpose?: 'recovery') => Promise<number[] | undefined>;
  __getLayerImagePng?: (
    layerId: string,
    purpose?: 'recovery'
  ) => Promise<CanvasLayerPng | undefined>;
  __getLayerImageDataRaw?: (layerId: string) => Promise<ImageData | null>;
  __getLayerTileRgbaPayloads?: (
    layerId: string,
    tiles: ArtboardManagedDirtyTileCoord[]
  ) => Promise<ArtboardManagedDirtyTileRasterPayload[]>;
  __getLayerBitmapRevision?: (layerId: string) => number | undefined;
  __prepareCanvasSnapshot?: () => Promise<void>;
  __loadLayerImages?: LayerImageLoader;
};

const WAIT_FOR_LAYER_IMAGE_LOADER_READY_TIMEOUT_MS = 4_000;
const LAYER_IMAGE_LOADER_READY_EVENT = 'sutu:layer-image-loader-ready';

function getCanvasExportWindow(): CanvasExportWindow {
  return window as CanvasExportWindow;
}

export async function prepareCanvasSnapshot(): Promise<void> {
  await getCanvasExportWindow().__prepareCanvasSnapshot?.();
}
export function canPrepareCanvasSnapshot(): boolean {
  return typeof getCanvasExportWindow().__prepareCanvasSnapshot === 'function';
}
export async function getCanvasLayerImageBytes(
  layerId: string,
  purpose?: 'recovery'
): Promise<number[] | undefined> {
  const read = getCanvasExportWindow().__getLayerImageBytes;
  return purpose ? read?.(layerId, purpose) : read?.(layerId);
}

export async function getCanvasLayerPng(
  layerId: string,
  purpose?: 'recovery'
): Promise<CanvasLayerPng | undefined> {
  return await getCanvasExportWindow().__getLayerImagePng?.(layerId, purpose);
}

export async function getCanvasLayerImageDataRaw(layerId: string): Promise<ImageData | null> {
  const getter = getCanvasExportWindow().__getLayerImageDataRaw;
  return getter ? await getter(layerId) : null;
}

export async function getCanvasLayerTileRgbaPayloads(
  layerId: string,
  tiles: ArtboardManagedDirtyTileCoord[]
): Promise<ArtboardManagedDirtyTileRasterPayload[]> {
  return (await getCanvasExportWindow().__getLayerTileRgbaPayloads?.(layerId, tiles)) ?? [];
}

export async function getCanvasThumbnailBytes(): Promise<number[] | undefined> {
  return getCanvasExportWindow().__getThumbnailBytes?.();
}

export async function getCanvasFlattenedImageBytes(): Promise<number[] | undefined> {
  return getCanvasExportWindow().__getFlattenedImageBytes?.();
}

export async function getCanvasFlattenedImageDataRaw(): Promise<ImageData | null> {
  const getter = getCanvasExportWindow().__getFlattenedImageDataRaw;
  return getter ? await getter() : null;
}

export async function getCanvasFlattenedImageDisplayCanvas(): Promise<
  HTMLCanvasElement | undefined
> {
  return await getCanvasExportWindow().__getFlattenedImageDisplayCanvas?.();
}

export function getCanvasLayerBitmapRevision(layerId: string): number | null {
  const revision = getCanvasExportWindow().__getLayerBitmapRevision?.(layerId);
  return typeof revision === 'number' && Number.isFinite(revision) ? revision : null;
}

async function waitForCanvasLayerImageLoader(): Promise<LayerImageLoader> {
  const win = getCanvasExportWindow();
  if (win.__loadLayerImages) return win.__loadLayerImages;

  await new Promise<void>((resolve) => {
    let settled = false;
    let timeoutId: number | null = null;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener(LAYER_IMAGE_LOADER_READY_EVENT, handleReady);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
    const resolveReady = () => {
      cleanup();
      resolve();
    };
    const handleReady = () => {
      if (win.__loadLayerImages) resolveReady();
    };
    const poll = () => {
      if (settled) return;
      if (win.__loadLayerImages) {
        resolveReady();
        return;
      }
      requestAnimationFrame(poll);
    };
    timeoutId = window.setTimeout(resolveReady, WAIT_FOR_LAYER_IMAGE_LOADER_READY_TIMEOUT_MS);
    window.addEventListener(LAYER_IMAGE_LOADER_READY_EVENT, handleReady);
    requestAnimationFrame(poll);
  });

  if (!win.__loadLayerImages) {
    throw new Error('[file] Canvas layer image loader unavailable while restoring project');
  }
  return win.__loadLayerImages;
}

export async function loadCanvasLayerImagesWhenReady(
  layers: LayerImageLoadPayload[],
  benchmarkSessionId?: string,
  options?: {
    onDeferredHydrated?: () => void;
    scheduleHydration?: (hydrate: () => Promise<void>) => Promise<void>;
    isCurrentDocument?: () => boolean;
  }
): Promise<'loaded' | 'deferred'> {
  const win = getCanvasExportWindow();
  if (win.__loadLayerImages) {
    await win.__loadLayerImages(layers, benchmarkSessionId);
    return 'loaded';
  }

  const hydrate = async () => {
    const loader = await waitForCanvasLayerImageLoader();
    if (options?.isCurrentDocument?.() === false) return;
    await loader(layers, benchmarkSessionId);
    options?.onDeferredHydrated?.();
  };
  const scheduled = options?.scheduleHydration ? options.scheduleHydration(hydrate) : hydrate();
  void scheduled.catch((error) => {
    console.error('[file] Deferred canvas layer hydration failed', error);
  });
  return 'deferred';
}

export function canParkCanvas() {
  const win = getCanvasExportWindow();
  return !!win.__loadLayerImages && !!win.__getLayerImagePng;
}
