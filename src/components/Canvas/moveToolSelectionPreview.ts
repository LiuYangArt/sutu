import type { SelectionSnapshot } from '@/stores/selection';
import { toNativeImageData } from '@/stores/compactSelectionMask';
import {
  clearCanvasWithOptionalClip,
  drawCanvasAtOffset,
  expandRect,
  intersectRect,
  normalizeClipRect,
  shiftRect,
  unionRect,
  type CanvasRect,
} from './moveToolRect';

export interface SelectionPreviewData {
  bounds: CanvasRect;
  maskCanvas: HTMLCanvasElement;
  floatingCanvas: HTMLCanvasElement;
}

// Selection mask rasterization uses a small edge expansion (see selection.ts/pathToMask).
// Keep move preview bounds aligned with that expansion to avoid edge clipping during drag.
export const SELECTION_MASK_EDGE_PAD_LEFT = 1;
export const SELECTION_MASK_EDGE_PAD_TOP = 1;
export const SELECTION_MASK_EDGE_PAD_RIGHT = 2;
export const SELECTION_MASK_EDGE_PAD_BOTTOM = 2;
export const MOVE_PREVIEW_DIRTY_PAD = 4;
export function createCanvasWithContext(
  width: number,
  height: number
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  } catch {
    ctx = null;
  }
  if (!ctx) return null;
  return { canvas, ctx };
}

export function createCanvasFromImageData(imageData: ImageData): HTMLCanvasElement | null {
  const created = createCanvasWithContext(imageData.width, imageData.height);
  if (!created) return null;
  created.ctx.putImageData(toNativeImageData(imageData), 0, 0);
  return created.canvas;
}

export function readCanvasImageData(canvas: HTMLCanvasElement): ImageData | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export function composeFloatingCanvas(args: {
  selection: SelectionPreviewData;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}): HTMLCanvasElement | null {
  const { selection, offsetX, offsetY, width, height } = args;
  const composed = createCanvasWithContext(width, height);
  if (!composed) return null;
  composed.ctx.clearRect(0, 0, width, height);
  composed.ctx.drawImage(
    selection.floatingCanvas,
    selection.bounds.left + offsetX,
    selection.bounds.top + offsetY
  );
  return composed.canvas;
}
export function composeFloatingImage(args: {
  selection: SelectionPreviewData;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}): ImageData | null {
  const { selection, offsetX, offsetY, width, height } = args;
  const composed = createCanvasWithContext(width, height);
  if (!composed) return null;
  composed.ctx.clearRect(0, 0, width, height);
  composed.ctx.drawImage(
    selection.floatingCanvas,
    selection.bounds.left + offsetX,
    selection.bounds.top + offsetY
  );
  return composed.ctx.getImageData(0, 0, width, height);
}

export function mergeFloatingSessionToLayer(args: {
  layerCtx: CanvasRenderingContext2D;
  baseImage: ImageData;
  floatingImage: ImageData;
  offsetX: number;
  offsetY: number;
}): boolean {
  const baseCanvas = createCanvasFromImageData(args.baseImage);
  const floatingCanvas = createCanvasFromImageData(args.floatingImage);
  if (!baseCanvas || !floatingCanvas) return false;
  args.layerCtx.clearRect(0, 0, args.baseImage.width, args.baseImage.height);
  args.layerCtx.drawImage(baseCanvas, 0, 0);
  args.layerCtx.drawImage(floatingCanvas, args.offsetX, args.offsetY);
  return true;
}

export function buildSelectionPreviewData(args: {
  sourceCanvas: HTMLCanvasElement;
  selectionMask: ImageData;
  bounds: SelectionSnapshot['bounds'];
  width: number;
  height: number;
  extractPixels?: boolean;
}): SelectionPreviewData | null {
  const { sourceCanvas, selectionMask, bounds, width, height, extractPixels = true } = args;
  const fallbackBounds: CanvasRect = { left: 0, top: 0, right: width, bottom: height };
  const targetBounds = bounds
    ? normalizeClipRect(
        {
          left: bounds.x - SELECTION_MASK_EDGE_PAD_LEFT,
          top: bounds.y - SELECTION_MASK_EDGE_PAD_TOP,
          right: bounds.x + bounds.width + SELECTION_MASK_EDGE_PAD_RIGHT,
          bottom: bounds.y + bounds.height + SELECTION_MASK_EDGE_PAD_BOTTOM,
        },
        width,
        height
      )
    : fallbackBounds;
  if (!targetBounds) return null;

  const localWidth = Math.max(1, targetBounds.right - targetBounds.left);
  const localHeight = Math.max(1, targetBounds.bottom - targetBounds.top);
  const mask = createCanvasWithContext(localWidth, localHeight);
  const floating = createCanvasWithContext(localWidth, localHeight);
  if (!mask || !floating) return null;

  const localMask = new ImageData(localWidth, localHeight);
  let hasMaskPixel = false;
  for (let y = 0; y < localHeight; y += 1) {
    for (let x = 0; x < localWidth; x += 1) {
      const srcX = targetBounds.left + x;
      const srcY = targetBounds.top + y;
      const srcIdx = (srcY * selectionMask.width + srcX) * 4 + 3;
      const dstIdx = (y * localWidth + x) * 4;
      const alpha = selectionMask.data[srcIdx] ?? 0;
      localMask.data[dstIdx] = 255;
      localMask.data[dstIdx + 1] = 255;
      localMask.data[dstIdx + 2] = 255;
      localMask.data[dstIdx + 3] = alpha;
      if (alpha > 0) {
        hasMaskPixel = true;
      }
    }
  }

  if (!hasMaskPixel) return null;

  mask.ctx.putImageData(localMask, 0, 0);

  floating.ctx.clearRect(0, 0, localWidth, localHeight);
  if (extractPixels) {
    floating.ctx.drawImage(sourceCanvas, -targetBounds.left, -targetBounds.top);
    floating.ctx.globalCompositeOperation = 'destination-in';
    floating.ctx.drawImage(mask.canvas, 0, 0);
    floating.ctx.globalCompositeOperation = 'source-over';
  }

  return {
    bounds: targetBounds,
    maskCanvas: mask.canvas,
    floatingCanvas: floating.canvas,
  };
}

export function buildSelectionAnchorBaseCanvas(args: {
  sourceCanvas: HTMLCanvasElement;
  selection: SelectionPreviewData;
  width: number;
  height: number;
}): HTMLCanvasElement | null {
  const base = createCanvasWithContext(args.width, args.height);
  if (!base) return null;
  base.ctx.clearRect(0, 0, args.width, args.height);
  base.ctx.drawImage(args.sourceCanvas, 0, 0);
  base.ctx.globalCompositeOperation = 'destination-out';
  base.ctx.drawImage(
    args.selection.maskCanvas,
    args.selection.bounds.left,
    args.selection.bounds.top
  );
  base.ctx.globalCompositeOperation = 'source-over';
  return base.canvas;
}

export function renderSelectionPreview(args: {
  ctx: CanvasRenderingContext2D;
  sourceCanvas: HTMLCanvasElement;
  selection: SelectionPreviewData;
  deltaX: number;
  deltaY: number;
  width: number;
  height: number;
  clipRect: CanvasRect | null;
}): void {
  const { ctx, sourceCanvas, selection, deltaX, deltaY, width, height, clipRect } = args;
  clearCanvasWithOptionalClip({ ctx, width, height, clipRect });
  drawCanvasAtOffset(ctx, sourceCanvas, 0, 0, clipRect);
  // sourceCanvas is already the pre-cut base image; cutting again causes secondary holes.
  ctx.globalCompositeOperation = 'source-over';
  drawCanvasAtOffset(
    ctx,
    selection.floatingCanvas,
    selection.bounds.left + deltaX,
    selection.bounds.top + deltaY,
    clipRect
  );
}

export function commitFullLayerMove(args: {
  layerCtx: CanvasRenderingContext2D;
  publish: () => void;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}): void {
  const { layerCtx, offsetX, offsetY, width, height } = args;
  const snapshot = createCanvasWithContext(width, height);
  if (!snapshot) throw Error('Missing move rollback canvas');
  snapshot.ctx.drawImage(layerCtx.canvas, 0, 0);
  try {
    layerCtx.clearRect(0, 0, width, height);
    layerCtx.drawImage(snapshot.canvas, offsetX, offsetY);
    args.publish();
  } catch (error) {
    layerCtx.clearRect(0, 0, width, height);
    layerCtx.drawImage(snapshot.canvas, 0, 0);
    throw error;
  }
}

export function computeFullMoveDirtyRect(args: {
  prevOffsetX: number;
  prevOffsetY: number;
  nextOffsetX: number;
  nextOffsetY: number;
  width: number;
  height: number;
  clipRect: CanvasRect | null;
}): CanvasRect | null {
  const { prevOffsetX, prevOffsetY, nextOffsetX, nextOffsetY, width, height, clipRect } = args;
  const canvasRect: CanvasRect = { left: 0, top: 0, right: width, bottom: height };
  const prevRect = intersectRect(
    {
      left: prevOffsetX,
      top: prevOffsetY,
      right: prevOffsetX + width,
      bottom: prevOffsetY + height,
    },
    canvasRect
  );
  const nextRect = intersectRect(
    {
      left: nextOffsetX,
      top: nextOffsetY,
      right: nextOffsetX + width,
      bottom: nextOffsetY + height,
    },
    canvasRect
  );

  const dirty = expandRect(unionRect(prevRect, nextRect), 2, width, height);
  return clipRect ? intersectRect(dirty, clipRect) : dirty;
}

export function computeSelectionMoveDirtyRect(args: {
  bounds: CanvasRect;
  prevOffsetX: number;
  prevOffsetY: number;
  nextOffsetX: number;
  nextOffsetY: number;
  width: number;
  height: number;
  clipRect: CanvasRect | null;
}): CanvasRect | null {
  const { bounds, prevOffsetX, prevOffsetY, nextOffsetX, nextOffsetY, width, height, clipRect } =
    args;
  const canvasRect: CanvasRect = { left: 0, top: 0, right: width, bottom: height };
  const prevFloating = intersectRect(shiftRect(bounds, prevOffsetX, prevOffsetY), canvasRect);
  const nextFloating = intersectRect(shiftRect(bounds, nextOffsetX, nextOffsetY), canvasRect);
  const baseRect = intersectRect(bounds, canvasRect);

  const dirty = expandRect(
    unionRect(baseRect, unionRect(prevFloating, nextFloating)),
    MOVE_PREVIEW_DIRTY_PAD,
    width,
    height
  );
  return clipRect ? intersectRect(dirty, clipRect) : dirty;
}
