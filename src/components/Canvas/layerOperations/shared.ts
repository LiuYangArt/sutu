import type React from 'react';
import type { SelectionPoint, SelectionSnapshot } from '@/stores/selection';
import { useSelectionStore } from '@/stores/selection';
import { toNativeImageData } from '@/stores/compactSelectionMask';
import { useDocumentStore, type Layer } from '@/stores/document';
import type { PushStrokeParams } from '@/stores/history';
import { LayerRenderer } from '@/utils/layerRenderer';
import { renderEmptyLayerThumbnail, renderLayerThumbnail } from '@/utils/layerThumbnail';
import type { Rect } from '@/utils/strokeBuffer';
import type {
  DecodedImageSource,
  ImportAnchorPoint,
  LayerSelectionStateSnapshot,
  PendingStrokeHistory,
} from './types';

export function cloneImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

export function createCanvasContext2D(
  width: number,
  height: number
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

export function toPushStrokeParams(pending: PendingStrokeHistory): PushStrokeParams {
  if (pending.snapshotMode === 'gpu') {
    return {
      layerId: pending.layerId,
      entryId: pending.entryId,
      snapshotMode: 'gpu',
      beforeImage: pending.beforeImage,
    };
  }
  return {
    layerId: pending.layerId,
    entryId: pending.entryId,
    snapshotMode: 'cpu',
    beforeImage: pending.beforeImage,
    snapshotRegion: pending.snapshotRegion,
    transferBeforeImage: Boolean(pending.snapshotRegion),
  };
}

export function cloneLayerSelectionState(
  selection: LayerSelectionStateSnapshot
): LayerSelectionStateSnapshot {
  return {
    activeLayerId: selection.activeLayerId,
    selectedLayerIds: [...selection.selectedLayerIds],
    layerSelectionAnchorId: selection.layerSelectionAnchorId,
  };
}

export function getDocumentLayerSelectionSnapshot(): LayerSelectionStateSnapshot {
  const docState = useDocumentStore.getState();
  return {
    activeLayerId: docState.activeLayerId,
    selectedLayerIds: [...docState.selectedLayerIds],
    layerSelectionAnchorId: docState.layerSelectionAnchorId,
  };
}

export function fillWithMask(
  ctx: CanvasRenderingContext2D,
  mask: ImageData,
  color: string,
  width: number,
  height: number
): void {
  const maskLayer = createCanvasContext2D(width, height);
  if (!maskLayer) throw Error('Fill mask allocation failed');

  maskLayer.ctx.putImageData(toNativeImageData(mask), 0, 0);
  maskLayer.ctx.globalCompositeOperation = 'source-in';
  maskLayer.ctx.fillStyle = color;
  maskLayer.ctx.fillRect(0, 0, width, height);
  ctx.drawImage(maskLayer.canvas, 0, 0);
}

export function pathToMask(
  paths: SelectionPoint[][],
  width: number,
  height: number
): ImageData | null {
  if (paths.length === 0) return null;

  const maskLayer = createCanvasContext2D(width, height);
  if (!maskLayer) return null;
  const { ctx } = maskLayer;

  ctx.fillStyle = 'white';
  ctx.beginPath();

  let hasContour = false;
  for (const contour of paths) {
    if (contour.length < 3) continue;
    const first = contour[0];
    if (!first) continue;

    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < contour.length; i += 1) {
      const point = contour[i];
      if (!point) continue;
      ctx.lineTo(point.x, point.y);
    }
    ctx.closePath();
    hasContour = true;
  }

  if (!hasContour) return null;
  ctx.fill('evenodd');
  return ctx.getImageData(0, 0, width, height);
}

export function getDuplicateSelectionMask(
  selectionOnly: boolean | undefined,
  width: number,
  height: number
): ImageData | null {
  if (!selectionOnly) return null;

  const selectionState = useSelectionStore.getState();
  if (!selectionState.hasSelection) return null;
  return selectionState.selectionMask ?? pathToMask(selectionState.selectionPath, width, height);
}

export function applyLayerDuplicateContent(
  sourceCanvas: HTMLCanvasElement,
  targetCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  selectionMask: ImageData | null
): void {
  targetCtx.clearRect(0, 0, width, height);

  if (!selectionMask) {
    targetCtx.drawImage(sourceCanvas, 0, 0);
    return;
  }

  const tempLayer = createCanvasContext2D(width, height);
  if (!tempLayer) return;

  tempLayer.ctx.drawImage(sourceCanvas, 0, 0);

  const maskLayer = createCanvasContext2D(width, height);
  if (!maskLayer) return;
  maskLayer.ctx.putImageData(toNativeImageData(selectionMask), 0, 0);

  tempLayer.ctx.save();
  tempLayer.ctx.globalCompositeOperation = 'destination-in';
  tempLayer.ctx.drawImage(maskLayer.canvas, 0, 0);
  tempLayer.ctx.restore();

  targetCtx.drawImage(tempLayer.canvas, 0, 0);
}

export function snapshotLayers(
  renderer: LayerRenderer,
  layers: Array<{ id: string }>
): Array<{ layerId: string; imageData: ImageData }> | null {
  const snapshots: Array<{ layerId: string; imageData: ImageData }> = [];
  for (const layer of layers) {
    const imageData = renderer.getLayerImageData(layer.id);
    if (!imageData) return null;
    snapshots.push({ layerId: layer.id, imageData });
  }
  return snapshots;
}

export function clampToCanvasBounds(
  bounds: { x: number; y: number; width: number; height: number },
  canvasWidth: number,
  canvasHeight: number
): { x: number; y: number; width: number; height: number } | null {
  const x = Math.max(0, Math.floor(bounds.x));
  const y = Math.max(0, Math.floor(bounds.y));
  const right = Math.min(canvasWidth, Math.ceil(bounds.x + bounds.width));
  const bottom = Math.min(canvasHeight, Math.ceil(bounds.y + bounds.height));
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export function getMaskBounds(
  mask: ImageData
): { x: number; y: number; width: number; height: number } | null {
  const { data, width, height } = mask;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) return null;
  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

export function resolveSelectionFillDirtyRect(
  width: number,
  height: number,
  selectionAfter: SelectionSnapshot
): Rect {
  const bounds = selectionAfter.bounds;
  if (!bounds) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  const left = Math.max(0, Math.floor(bounds.x));
  const top = Math.max(0, Math.floor(bounds.y));
  const right = Math.min(width, Math.ceil(bounds.x + bounds.width));
  const bottom = Math.min(height, Math.ceil(bounds.y + bounds.height));
  if (right <= left || bottom <= top) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  return { left, top, right, bottom };
}

export function getNextPastedLayerName(layers: Layer[]): string {
  let maxIndex = 0;
  for (const layer of layers) {
    const matched = /^Pasted Image (\d+)$/.exec(layer.name);
    if (!matched) continue;
    const value = Number.parseInt(matched[1] ?? '0', 10);
    if (Number.isFinite(value) && value > maxIndex) {
      maxIndex = value;
    }
  }
  return `Pasted Image ${maxIndex + 1}`;
}

export function sanitizeLayerName(baseName: string): string {
  const trimmed = baseName.trim();
  return trimmed.length > 0 ? trimmed : 'Layer';
}

export function getUniqueLayerName(baseName: string, layers: Layer[]): string {
  const normalizedBase = sanitizeLayerName(baseName);
  const existing = new Set(layers.map((layer) => layer.name));
  if (!existing.has(normalizedBase)) return normalizedBase;

  let nextIndex = 2;
  while (existing.has(`${normalizedBase} ${nextIndex}`)) {
    nextIndex += 1;
  }
  return `${normalizedBase} ${nextIndex}`;
}

export function getFileLayerBaseName(fileName: string): string {
  const normalized = fileName.replace(/\.[^/.]+$/, '').trim();
  return normalized.length > 0 ? normalized : 'Image';
}

export function isImageFile(file: File): boolean {
  if (file.type.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|bmp|gif|tiff?|svg)$/i.test(file.name);
}

export function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function getImportedPlacement(
  docWidth: number,
  docHeight: number,
  imageWidth: number,
  imageHeight: number,
  anchorPoint?: ImportAnchorPoint | null
): { x: number; y: number; width: number; height: number } {
  const safeImageWidth = Math.max(1, imageWidth);
  const safeImageHeight = Math.max(1, imageHeight);
  const scale = Math.min(1, docWidth / safeImageWidth, docHeight / safeImageHeight);
  const width = Math.max(1, Math.round(safeImageWidth * scale));
  const height = Math.max(1, Math.round(safeImageHeight * scale));
  const maxX = Math.max(0, docWidth - width);
  const maxY = Math.max(0, docHeight - height);

  let x: number;
  let y: number;
  if (anchorPoint) {
    x = Math.round(anchorPoint.x - width / 2);
    y = Math.round(anchorPoint.y - height / 2);
    x = clampNumber(x, 0, maxX);
    y = clampNumber(y, 0, maxY);
  } else {
    x = Math.round((docWidth - width) / 2);
    y = Math.round((docHeight - height) / 2);
  }

  return { x, y, width, height };
}

export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png'): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type);
  });
}

export function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

export async function decodeImageBlob(blob: Blob): Promise<DecodedImageSource> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  let revokeOnError = true;
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode image'));
      img.src = objectUrl;
    });
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    revokeOnError = false;
    return {
      source: image,
      width,
      height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } finally {
    if (revokeOnError) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export async function readImageBlobFromClipboard(): Promise<Blob | null> {
  const clipboardApi = (
    navigator as Navigator & {
      clipboard?: {
        read?: () => Promise<Array<{ types: string[]; getType: (type: string) => Promise<Blob> }>>;
      };
    }
  ).clipboard;

  if (!clipboardApi?.read) return null;

  try {
    const items = await clipboardApi.read();
    for (const item of items) {
      for (const type of item.types) {
        if (!type.toLowerCase().startsWith('image/')) continue;
        return item.getType(type);
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function readImageBlobFromDataTransfer(dataTransfer?: DataTransfer | null): Blob | null {
  if (!dataTransfer) return null;

  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== 'file' || !item.type.toLowerCase().startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) return file;
  }

  for (const file of Array.from(dataTransfer.files ?? [])) {
    if (isImageFile(file)) return file;
  }

  return null;
}

export async function writeImageBlobToClipboard(blob: Blob): Promise<boolean> {
  const clipboardApi = (
    navigator as Navigator & {
      clipboard?: {
        write?: (data: ClipboardItem[]) => Promise<void>;
      };
    }
  ).clipboard;

  if (!clipboardApi?.write || typeof ClipboardItem === 'undefined') {
    return false;
  }

  const mimeType = blob.type && blob.type.length > 0 ? blob.type : 'image/png';
  try {
    await clipboardApi.write([new ClipboardItem({ [mimeType]: blob })]);
    return true;
  } catch {
    return false;
  }
}

export function updateLayerThumbnailWithRenderer(
  layerRendererRef: React.RefObject<LayerRenderer | null>,
  updateLayerThumbnail: (layerId: string, thumbnail: string) => void,
  layerId: string,
  docWidth: number,
  docHeight: number
): void {
  if (!layerRendererRef.current) return;
  const layer = layerRendererRef.current.getLayer(layerId);
  if (!layer) return;

  const thumb =
    layer.hasAllocatedCanvas && !layer.hasAllocatedCanvas()
      ? renderEmptyLayerThumbnail(docWidth, docHeight, layer.getPendingFillColor?.() ?? null)
      : renderLayerThumbnail(layer.canvas, docWidth, docHeight);
  if (thumb) updateLayerThumbnail(layerId, thumb);
}
