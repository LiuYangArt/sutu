import {
  clampSkyspherePitch,
  computeSkysphereImageCircleDocBounds,
} from '@/components/Canvas/canvasUi/skysphereProjection';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import type { Rect } from '@/utils/strokeBuffer';
import { getSkysphereTanHalfFovY } from '@/utils/skysphereCamera';
import { computeTextureEffectiveRadius } from './strokeAccumulator/utils';
import type { BoundingBox, DabInstanceData, TextureDabInstanceData } from './types';
import { calculateEffectiveRadius } from './types';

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

type RadiusResolver<TDab> = (dab: TDab) => number;

function normalizeDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function emptyBoundingBox(): BoundingBox {
  return { x: 0, y: 0, width: 0, height: 0 };
}

function resolveRenderScale(renderScale: number): number {
  return Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1;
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
  const pitch = clampSkyspherePitch(context.angles.pitch);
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

function computeImageCircleBounds<TDab extends { x: number; y: number }>(params: {
  dab: TDab;
  radius: number;
  context: SkysphereStrokeProjectionContext;
  scale: number;
}) {
  const { dab, radius, context, scale } = params;
  return computeSkysphereImageCircleDocBounds({
    centerX: dab.x / scale,
    centerY: dab.y / scale,
    radius: radius / scale,
    angles: context.angles,
    documentWidth: context.documentWidth,
    documentHeight: context.documentHeight,
    surfaceWidth: context.surfaceWidth,
    surfaceHeight: context.surfaceHeight,
    margin: 4,
  });
}

function computeProjectiveBoundingBox<TDab extends { x: number; y: number }>(
  dabs: TDab[],
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number,
  renderScale: number,
  resolveRadius: RadiusResolver<TDab>
): BoundingBox {
  if (dabs.length === 0) {
    return emptyBoundingBox();
  }

  const scale = resolveRenderScale(renderScale);
  const normalized = normalizeSkysphereProjectionContext(context, canvasWidth, canvasHeight);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const dab of dabs) {
    const bounds = computeImageCircleBounds({
      dab,
      radius: resolveRadius(dab),
      context: normalized,
      scale,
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

export function computeSkysphereProjectiveBoundingBox(
  dabs: DabInstanceData[],
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number,
  renderScale: number = 1
): BoundingBox {
  return computeProjectiveBoundingBox(
    dabs,
    context,
    canvasWidth,
    canvasHeight,
    renderScale,
    (dab) => calculateEffectiveRadius(dab.size, dab.hardness)
  );
}

export function computeSkysphereProjectiveTextureBoundingBox(
  dabs: TextureDabInstanceData[],
  context: SkysphereStrokeProjectionContext,
  canvasWidth: number,
  canvasHeight: number,
  renderScale: number = 1
): BoundingBox {
  return computeProjectiveBoundingBox(
    dabs,
    context,
    canvasWidth,
    canvasHeight,
    renderScale,
    (dab) => computeTextureEffectiveRadius(dab.size, dab.roundness, dab.texWidth, dab.texHeight)
  );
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
  const normalized = normalizeSkysphereProjectionContext(context, canvasWidth, canvasHeight);
  const bounds = computeImageCircleBounds({
    dab: { x: centerX, y: centerY },
    radius: calculateEffectiveRadius(radius, hardness),
    context: normalized,
    scale: 1,
  });

  return {
    left: Math.max(0, Math.floor(bounds.x)),
    top: Math.max(0, Math.floor(bounds.y)),
    right: Math.min(canvasWidth, Math.ceil(bounds.x + bounds.width)),
    bottom: Math.min(canvasHeight, Math.ceil(bounds.y + bounds.height)),
  };
}
