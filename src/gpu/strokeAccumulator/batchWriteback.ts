import type { Rect } from '@/utils/strokeBuffer';
import {
  calculateEffectiveRadius,
  type BoundingBox,
  type DabInstanceData,
  type TextureDabInstanceData,
} from '@/gpu/types';
import { computeTextureEffectiveRadius } from './utils';

export const BATCH_BBOX_MARGIN_TEXELS = 4;
export const INCREMENTAL_POST_PAD_LOGICAL_PX = 4;
export const STROKE_CLEAR_PAD_TEXELS = 8;

export function clampTexelBoundingBox(
  bbox: BoundingBox,
  textureWidth: number,
  textureHeight: number
): BoundingBox {
  const x = Math.max(0, Math.min(Math.floor(bbox.x), textureWidth));
  const y = Math.max(0, Math.min(Math.floor(bbox.y), textureHeight));
  const right = Math.max(x, Math.min(Math.ceil(bbox.x + bbox.width), textureWidth));
  const bottom = Math.max(y, Math.min(Math.ceil(bbox.y + bbox.height), textureHeight));
  return {
    x,
    y,
    width: right - x,
    height: bottom - y,
  };
}

export function computeParametricBatchTexelBbox(
  dabs: ArrayLike<DabInstanceData>,
  textureWidth: number,
  textureHeight: number,
  margin: number = BATCH_BBOX_MARGIN_TEXELS
): BoundingBox {
  if (dabs.length === 0 || textureWidth <= 0 || textureHeight <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasNumericDabs = false;

  for (let i = 0; i < dabs.length; i += 1) {
    const dab = dabs[i];
    if (
      !dab ||
      typeof dab.x !== 'number' ||
      typeof dab.y !== 'number' ||
      typeof dab.size !== 'number' ||
      typeof dab.hardness !== 'number'
    ) {
      continue;
    }
    hasNumericDabs = true;
    const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
    minX = Math.min(minX, dab.x - effectiveRadius);
    minY = Math.min(minY, dab.y - effectiveRadius);
    maxX = Math.max(maxX, dab.x + effectiveRadius);
    maxY = Math.max(maxY, dab.y + effectiveRadius);
  }

  if (!hasNumericDabs) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const x = Math.max(0, Math.floor(minX) - margin);
  const y = Math.max(0, Math.floor(minY) - margin);
  const right = Math.min(textureWidth, Math.ceil(maxX) + margin);
  const bottom = Math.min(textureHeight, Math.ceil(maxY) + margin);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

export function computeTextureBatchTexelBbox(
  dabs: ArrayLike<TextureDabInstanceData>,
  textureWidth: number,
  textureHeight: number,
  margin: number = BATCH_BBOX_MARGIN_TEXELS
): BoundingBox {
  if (dabs.length === 0 || textureWidth <= 0 || textureHeight <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasNumericDabs = false;

  for (let i = 0; i < dabs.length; i += 1) {
    const dab = dabs[i];
    if (
      !dab ||
      typeof dab.x !== 'number' ||
      typeof dab.y !== 'number' ||
      typeof dab.size !== 'number'
    ) {
      continue;
    }
    hasNumericDabs = true;
    const effectiveRadius = computeTextureEffectiveRadius(
      dab.size,
      dab.roundness ?? 1,
      dab.texWidth ?? 1,
      dab.texHeight ?? 1
    );
    minX = Math.min(minX, dab.x - effectiveRadius);
    minY = Math.min(minY, dab.y - effectiveRadius);
    maxX = Math.max(maxX, dab.x + effectiveRadius);
    maxY = Math.max(maxY, dab.y + effectiveRadius);
  }

  if (!hasNumericDabs) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const x = Math.max(0, Math.floor(minX) - margin);
  const y = Math.max(0, Math.floor(minY) - margin);
  const right = Math.min(textureWidth, Math.ceil(maxX) + margin);
  const bottom = Math.min(textureHeight, Math.ceil(maxY) + margin);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

export function isValidLogicalRect(rect: Rect | null | undefined): rect is Rect {
  return Boolean(
    rect &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.bottom) &&
    rect.right > rect.left &&
    rect.bottom > rect.top
  );
}

export function unionLogicalRects(
  a: Rect | null | undefined,
  b: Rect | null | undefined
): Rect | null {
  const validA = isValidLogicalRect(a);
  const validB = isValidLogicalRect(b);
  if (validA && validB) {
    return {
      left: Math.min(a.left, b.left),
      top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right),
      bottom: Math.max(a.bottom, b.bottom),
    };
  }
  if (validA) return { ...a };
  if (validB) return { ...b };
  return null;
}

export function padAndClampLogicalRect(args: {
  rect: Rect | null | undefined;
  width: number;
  height: number;
  pad?: number;
}): Rect | null {
  if (!isValidLogicalRect(args.rect)) return null;
  const pad = args.pad ?? INCREMENTAL_POST_PAD_LOGICAL_PX;
  const left = Math.max(0, Math.floor(args.rect.left - pad));
  const top = Math.max(0, Math.floor(args.rect.top - pad));
  const right = Math.min(args.width, Math.ceil(args.rect.right + pad));
  const bottom = Math.min(args.height, Math.ceil(args.rect.bottom + pad));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}
