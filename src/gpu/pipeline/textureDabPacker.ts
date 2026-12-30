/**
 * textureDabPacker - CPU precomputation and 64-byte aligned packing for TextureDabData.
 *
 * Precomputes per-dab trig (cos/sin of -angle), aspect+roundness half dimensions,
 * reciprocal half dimensions, and effective bounding radius on CPU so compute
 * shaders avoid per-pixel trig and divisions inside the inner dab loop.
 */

import type { BoundingBox, TextureDabInstanceData } from '../types';

// Must match WGSL struct TextureDabData (16 floats = 64 bytes, 16-byte aligned).
export const TEXTURE_DAB_DATA_FLOATS = 16;
export const TEXTURE_DAB_DATA_SIZE = 64;

export interface TextureDabHalfDims {
  halfWidth: number;
  halfHeight: number;
  invHalfWidth: number;
  invHalfHeight: number;
  effectiveRadius: number;
}

/**
 * Compute texture dab half dimensions, reciprocals, and circumscribed diagonal radius.
 * Matches computeTextureBrush.wgsl and computeDualTextureMask.wgsl.
 */
export function computeTextureDabHalfDims(
  size: number,
  roundness: number,
  texWidth: number,
  texHeight: number,
  minDiameter: number = 0
): TextureDabHalfDims {
  const safeTexW = Math.max(1.0, texWidth);
  const safeTexH = Math.max(1.0, texHeight);
  const texAspect = safeTexW / safeTexH;
  const diameter = minDiameter > 0 ? Math.max(minDiameter, size) : size;

  let baseHalfWidth: number;
  let baseHalfHeight: number;
  if (texAspect >= 1.0) {
    baseHalfWidth = diameter * 0.5;
    baseHalfHeight = baseHalfWidth / texAspect;
  } else {
    baseHalfHeight = diameter * 0.5;
    baseHalfWidth = baseHalfHeight * texAspect;
  }

  const halfWidth = baseHalfWidth;
  const halfHeight = baseHalfHeight * roundness;
  const invHalfWidth = halfWidth > 1e-6 ? 1.0 / halfWidth : 0.0;
  const invHalfHeight = halfHeight > 1e-6 ? 1.0 / halfHeight : 0.0;
  const effectiveRadius = Math.hypot(halfWidth, halfHeight);

  return {
    halfWidth,
    halfHeight,
    invHalfWidth,
    invHalfHeight,
    effectiveRadius,
  };
}

/**
 * Anti-anisotropic texture LOD formula matching WGSL compute_texture_lod().
 * Uses the MIN texels-per-pixel ratio across both axes with a -0.5 sharpness bias
 * and locks lod = 0 when upscaling or near 1:1 (ratio < 1.5), preventing flat tips
 * (roundness << 1) from over-blurring along their major axis.
 */
export function computeTextureMipLod(
  texWidth: number,
  texHeight: number,
  halfWidth: number,
  halfHeight: number
): number {
  const minTexelsPerPx = Math.min(
    Math.max(1.0, texWidth) / Math.max(1.0, 2.0 * halfWidth),
    Math.max(1.0, texHeight) / Math.max(1.0, 2.0 * halfHeight)
  );
  if (minTexelsPerPx < 1.5) {
    return 0.0;
  }
  return Math.max(0.0, Math.log2(minTexelsPerPx) - 0.5);
}

/**
 * Pack TextureDabInstanceData array into a Float32Array (64 bytes per dab).
 */
export function packTextureDabDataInto(
  dabs: TextureDabInstanceData[],
  target: Float32Array,
  startIndex: number,
  minDiameter: number = 0
): void {
  for (let i = 0; i < dabs.length; i += 1) {
    const dab = dabs[i]!;
    const dims = computeTextureDabHalfDims(
      dab.size,
      dab.roundness,
      dab.texWidth,
      dab.texHeight,
      minDiameter
    );
    const negAngle = -dab.angle;
    const offset = startIndex + i * TEXTURE_DAB_DATA_FLOATS;

    target[offset + 0] = dab.x;
    target[offset + 1] = dab.y;
    target[offset + 2] = dab.size;
    target[offset + 3] = dab.roundness;
    target[offset + 4] = Math.cos(negAngle);
    target[offset + 5] = Math.sin(negAngle);
    target[offset + 6] = dab.r;
    target[offset + 7] = dab.g;
    target[offset + 8] = dab.b;
    target[offset + 9] = dab.dabOpacity;
    target[offset + 10] = dab.flow;
    target[offset + 11] = dims.halfWidth;
    target[offset + 12] = dims.halfHeight;
    target[offset + 13] = dims.invHalfWidth;
    target[offset + 14] = dims.invHalfHeight;
    target[offset + 15] = dims.effectiveRadius;
  }
}

/**
 * Compute precise batch bounding box for texture dabs (aligned with batchWriteback margin).
 */
export function computeTextureDabsPreciseBbox(
  dabs: TextureDabInstanceData[],
  canvasWidth: number,
  canvasHeight: number,
  margin: number = 4,
  minDiameter: number = 0
): BoundingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < dabs.length; i += 1) {
    const dab = dabs[i]!;
    const dims = computeTextureDabHalfDims(
      dab.size,
      Math.max(0.01, dab.roundness),
      dab.texWidth,
      dab.texHeight,
      minDiameter
    );
    const r = dims.effectiveRadius;
    minX = Math.min(minX, dab.x - r);
    minY = Math.min(minY, dab.y - r);
    maxX = Math.max(maxX, dab.x + r);
    maxY = Math.max(maxY, dab.y + r);
  }

  const x = Math.max(0, Math.floor(minX) - margin);
  const y = Math.max(0, Math.floor(minY) - margin);
  const right = Math.min(canvasWidth, Math.ceil(maxX) + margin);
  const bottom = Math.min(canvasHeight, Math.ceil(maxY) + margin);

  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}
