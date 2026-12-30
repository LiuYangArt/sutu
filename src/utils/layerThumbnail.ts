const MAX_THUMB_HEIGHT = 32;
const MIN_THUMB_WIDTH = 32;
const MAX_THUMB_WIDTH = 80;

const emptyThumbCache = new Map<string, string>();
const MAX_EMPTY_THUMB_CACHE_ENTRIES = 32;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function getLayerThumbnailSize(
  docWidth: number,
  docHeight: number
): { width: number; height: number } {
  const safeWidth = docWidth > 0 ? docWidth : 1;
  const safeHeight = docHeight > 0 ? docHeight : 1;
  const aspectRatio = safeWidth / safeHeight;
  const height = MAX_THUMB_HEIGHT;
  const width = clamp(Math.round(height * aspectRatio), MIN_THUMB_WIDTH, MAX_THUMB_WIDTH);
  return { width, height };
}

/**
 * Generates a thumbnail for an unallocated transparent or solid-color layer
 * without instantiating a full-document 2D HTMLCanvasElement.
 */
export function renderEmptyLayerThumbnail(
  docWidth: number,
  docHeight: number,
  fillColor?: string | null
): string | undefined {
  const { width, height } = getLayerThumbnailSize(docWidth, docHeight);
  const cacheKey = `${width}x${height}:${fillColor ?? ''}`;
  const cached = emptyThumbCache.get(cacheKey);
  if (cached) return cached;

  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = width;
  thumbCanvas.height = height;

  const ctx = thumbCanvas.getContext('2d');
  if (!ctx) return undefined;

  ctx.clearRect(0, 0, width, height);
  if (fillColor) {
    ctx.fillStyle = fillColor;
    ctx.fillRect(0, 0, width, height);
  }

  const dataUrl = thumbCanvas.toDataURL('image/png');
  if (emptyThumbCache.size >= MAX_EMPTY_THUMB_CACHE_ENTRIES) {
    emptyThumbCache.clear();
  }
  emptyThumbCache.set(cacheKey, dataUrl);
  return dataUrl;
}

export function renderLayerThumbnail(
  layerCanvas: HTMLCanvasElement,
  docWidth: number,
  docHeight: number
): string | undefined {
  const { width, height } = getLayerThumbnailSize(docWidth, docHeight);

  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = width;
  thumbCanvas.height = height;

  const ctx = thumbCanvas.getContext('2d');
  if (!ctx) return undefined;

  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(layerCanvas, 0, 0, width, height);

  return thumbCanvas.toDataURL('image/png');
}
