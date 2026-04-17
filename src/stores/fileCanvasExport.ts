import type {
  ArtboardManagedDirtyTileCoord,
  ArtboardManagedDirtyTileRasterPayload,
} from '@/artboard/types';

type CanvasExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
  __getLayerTileRgbaPayloads?: (
    layerId: string,
    tiles: ArtboardManagedDirtyTileCoord[]
  ) => Promise<ArtboardManagedDirtyTileRasterPayload[]>;
  __getLayerBitmapRevision?: (layerId: string) => number | undefined;
};

function getCanvasExportWindow(): CanvasExportWindow {
  return window as CanvasExportWindow;
}

export async function getCanvasLayerImageBytes(layerId: string): Promise<number[] | undefined> {
  return getCanvasExportWindow().__getLayerImageBytes?.(layerId);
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

export function getCanvasLayerBitmapRevision(layerId: string): number | null {
  const revision = getCanvasExportWindow().__getLayerBitmapRevision?.(layerId);
  return typeof revision === 'number' && Number.isFinite(revision) ? revision : null;
}
