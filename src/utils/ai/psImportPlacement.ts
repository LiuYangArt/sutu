import type { SelectionBounds } from '@/stores/selection';
import type { AiSelectionRegion } from '@/types/ai';
import { findNearestPsAspectRatioItem } from './psAspectRatio';

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sanitizeDimension(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.round(value));
}

export function computePsGenerationRegion(
  selectionBounds: SelectionBounds | null,
  canvasWidth: number,
  canvasHeight: number
): AiSelectionRegion | null {
  if (!selectionBounds) return null;
  if (selectionBounds.width <= 0 || selectionBounds.height <= 0) return null;

  const safeCanvasWidth = sanitizeDimension(canvasWidth);
  const safeCanvasHeight = sanitizeDimension(canvasHeight);

  const selectionWidth = sanitizeDimension(selectionBounds.width);
  const selectionHeight = sanitizeDimension(selectionBounds.height);
  const selectionLeft = Math.round(selectionBounds.x);
  const selectionTop = Math.round(selectionBounds.y);
  const selectionRatio = selectionWidth / selectionHeight;
  const closestRatio = findNearestPsAspectRatioItem(selectionWidth, selectionHeight);

  const targetRatio = closestRatio.width / closestRatio.height;
  let regionWidth = selectionWidth;
  let regionHeight = selectionHeight;

  if (selectionRatio < targetRatio) {
    regionHeight = selectionHeight;
    regionWidth = Math.round(regionHeight * targetRatio);
  } else if (selectionRatio > targetRatio) {
    regionWidth = selectionWidth;
    regionHeight = Math.round(regionWidth / targetRatio);
  }

  const regionLeft = Math.round(selectionLeft + (selectionWidth - regionWidth) / 2);
  const regionTop = Math.round(selectionTop + (selectionHeight - regionHeight) / 2);

  const finalLeft = clamp(regionLeft, 0, safeCanvasWidth - regionWidth);
  const finalTop = clamp(regionTop, 0, safeCanvasHeight - regionHeight);

  return {
    x: finalLeft,
    y: finalTop,
    width: regionWidth,
    height: regionHeight,
  };
}

export interface PsImportPlacement {
  offsetX: number;
  offsetY: number;
  drawWidth: number;
  drawHeight: number;
}

export function computePsImportPlacement(params: {
  imageWidth: number;
  imageHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  region: AiSelectionRegion | null;
}): PsImportPlacement {
  const imageWidth = sanitizeDimension(params.imageWidth);
  const imageHeight = sanitizeDimension(params.imageHeight);
  const canvasWidth = sanitizeDimension(params.canvasWidth);
  const canvasHeight = sanitizeDimension(params.canvasHeight);

  if (!params.region || params.region.width <= 0 || params.region.height <= 0) {
    const scale = canvasHeight / imageHeight;
    const drawWidth = imageWidth * scale;
    const drawHeight = imageHeight * scale;
    return {
      offsetX: (canvasWidth - drawWidth) / 2,
      offsetY: (canvasHeight - drawHeight) / 2,
      drawWidth,
      drawHeight,
    };
  }

  const region = params.region;
  const regionRatio = region.width / region.height;
  const layerRatio = imageWidth / imageHeight;
  const scale = regionRatio > layerRatio ? region.height / imageHeight : region.width / imageWidth;
  const drawWidth = imageWidth * scale;
  const drawHeight = imageHeight * scale;
  const regionCenterX = region.x + region.width / 2;
  const regionCenterY = region.y + region.height / 2;

  return {
    offsetX: regionCenterX - drawWidth / 2,
    offsetY: regionCenterY - drawHeight / 2,
    drawWidth,
    drawHeight,
  };
}
