import { computeSkysphereImageCircleDocBounds } from '@/components/Canvas/canvasUi/skysphereProjection';
import { getSkysphereTanHalfFovY } from '@/utils/skysphereCamera';
import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from './types';
import { calculateEffectiveRadius } from './types';
import { computeTextureEffectiveRadius } from './strokeAccumulator/utils';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import type { Rect } from '@/utils/strokeBuffer';

export const SKYSPHERE_PROJECTION_UNIFORM_BYTES = 48;

export interface SkysphereProjectionUniformData {
  cosYaw: number;
  sinYaw: number;
  cosPitch: number;
  sinPitch: number;
  tanHalfFov: number;
  aspect: number;
  docWidth: number;
  docHeight: number;
  surfaceWidth: number;
  surfaceHeight: number;
}

function normalizeDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function normalizeSkysphereProjectionContext(
  context: SkysphereStrokeProjectionContext,
  fallbackWidth: number,
  fallbackHeight: number
): SkysphereStrokeProjectionContext {
  return {
    angles: { ...context.angles },
    documentWidth: normalizeDimension(context.documentWidth, fallbackWidth),
    documentHeight: normalizeDimension(context.documentHeight, fallbackHeight),
    surfaceWidth: normalizeDimension(context.surfaceWidth, fallbackWidth),
    surfaceHeight: normalizeDimension(context.surfaceHeight, fallbackHeight),
  };
}

export function createSkysphereProjectionUniformData(
  context: SkysphereStrokeProjectionContext
): SkysphereProjectionUniformData {
  const pitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, context.angles.pitch));
  return {
    cosYaw: Math.cos(context.angles.yaw),
    sinYaw: Math.sin(context.angles.yaw),
    cosPitch: Math.cos(pitch),
    sinPitch: Math.sin(pitch),
    tanHalfFov: getSkysphereTanHalfFovY(context.angles.fovDegrees),
    aspect: context.documentWidth / context.documentHeight,
    docWidth: context.documentWidth,
    docHeight: context.documentHeight,
    surfaceWidth: context.surfaceWidth,
    surfaceHeight: context.surfaceHeight,
  };
}

export function writeSkysphereProjectionUniformData(
  view: DataView,
  byteOffset: number,
  context: SkysphereStrokeProjectionContext
): void {
  const data = createSkysphereProjectionUniformData(context);
  view.setFloat32(byteOffset + 0, data.cosYaw, true);
  view.setFloat32(byteOffset + 4, data.sinYaw, true);
  view.setFloat32(byteOffset + 8, data.cosPitch, true);
  view.setFloat32(byteOffset + 12, data.sinPitch, true);
  view.setFloat32(byteOffset + 16, data.tanHalfFov, true);
  view.setFloat32(byteOffset + 20, data.aspect, true);
  view.setFloat32(byteOffset + 24, data.docWidth, true);
  view.setFloat32(byteOffset + 28, data.docHeight, true);
  view.setFloat32(byteOffset + 32, data.surfaceWidth, true);
  view.setFloat32(byteOffset + 36, data.surfaceHeight, true);
  view.setFloat32(byteOffset + 40, 0, true);
  view.setFloat32(byteOffset + 44, 0, true);
}

export function computeSkysphereProjectiveBoundingBox(
  dabs: DabInstanceData[],
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number,
  renderScale: number = 1
): BoundingBox {
  if (dabs.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const normalized = normalizeSkysphereProjectionContext(context, canvasWidth, canvasHeight);
  const scale = Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const dab of dabs) {
    const radius = calculateEffectiveRadius(dab.size, dab.hardness);
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: dab.x / scale,
      centerY: dab.y / scale,
      radius: radius / scale,
      angles: normalized.angles,
      documentWidth: normalized.documentWidth,
      documentHeight: normalized.documentHeight,
      surfaceWidth: normalized.surfaceWidth,
      surfaceHeight: normalized.surfaceHeight,
      margin: 4,
    });
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.width);
    maxY = Math.max(maxY, bounds.y + bounds.height);
  }

  const x = Math.max(0, Math.floor(minX * scale));
  const y = Math.max(0, Math.floor(minY * scale));
  const right = Math.min(canvasWidth, Math.ceil(maxX * scale));
  const bottom = Math.min(canvasHeight, Math.ceil(maxY * scale));
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}
export function computeSkysphereProjectiveTextureBoundingBox(
  dabs: TextureDabInstanceData[],
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number,
  renderScale: number = 1
): BoundingBox {
  if (dabs.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const normalized = normalizeSkysphereProjectionContext(context, canvasWidth, canvasHeight);
  const scale = Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const dab of dabs) {
    const radius = computeTextureEffectiveRadius(
      dab.size,
      dab.roundness,
      dab.texWidth,
      dab.texHeight
    );
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: dab.x / scale,
      centerY: dab.y / scale,
      radius: radius / scale,
      angles: normalized.angles,
      documentWidth: normalized.documentWidth,
      documentHeight: normalized.documentHeight,
      surfaceWidth: normalized.surfaceWidth,
      surfaceHeight: normalized.surfaceHeight,
      margin: 4,
    });
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.width);
    maxY = Math.max(maxY, bounds.y + bounds.height);
  }

  const x = Math.max(0, Math.floor(minX * scale));
  const y = Math.max(0, Math.floor(minY * scale));
  const right = Math.min(canvasWidth, Math.ceil(maxX * scale));
  const bottom = Math.min(canvasHeight, Math.ceil(maxY * scale));
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

export function computeSkysphereProjectiveDirtyRect(
  centerX: number,
  centerY: number,
  radius: number,
  hardness: number,
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number
): Rect {
  const effectiveRadius = calculateEffectiveRadius(radius, hardness);
  const normalized = normalizeSkysphereProjectionContext(context, canvasWidth, canvasHeight);
  const bounds = computeSkysphereImageCircleDocBounds({
    centerX,
    centerY,
    radius: effectiveRadius,
    angles: normalized.angles,
    documentWidth: normalized.documentWidth,
    documentHeight: normalized.documentHeight,
    surfaceWidth: normalized.surfaceWidth,
    surfaceHeight: normalized.surfaceHeight,
    margin: 4,
  });
  return {
    left: Math.max(0, Math.floor(bounds.x)),
    top: Math.max(0, Math.floor(bounds.y)),
    right: Math.min(canvasWidth, Math.ceil(bounds.x + bounds.width)),
    bottom: Math.min(canvasHeight, Math.ceil(bounds.y + bounds.height)),
  };
}
