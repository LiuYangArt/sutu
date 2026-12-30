/**
 * computeBrushUniforms - Shared uniform packing and small utility helpers for
 * ComputeBrushPipeline and ComputeTextureBrushPipeline.
 */

import type { BoundingBox, GPUPatternSettings } from '../types';

export const COMPUTE_BRUSH_UNIFORM_BUFFER_SIZE = 128;
export const COMPUTE_BRUSH_MAX_DABS_PER_BATCH = 128;
export const COMPUTE_BRUSH_MAX_TILES_PER_BATCH = 256;

const PATTERN_BLEND_MODE_IDS: Record<string, number> = {
  multiply: 0,
  subtract: 1,
  darken: 2,
  overlay: 3,
  colorDodge: 4,
  colorBurn: 5,
  linearBurn: 6,
  hardMix: 7,
  linearHeight: 8,
  height: 9,
};

export function alignTo(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

export function shouldLogBrushUploadDebug(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { __gpuBrushUploadDebug?: boolean }).__gpuBrushUploadDebug);
}

export function createSolidTexture1x1(
  device: GPUDevice,
  label: string,
  rgba: [number, number, number, number]
): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    new Uint8Array(rgba),
    { bytesPerRow: 4 },
    { width: 1, height: 1 }
  );
  return texture;
}

export function createDefaultBrushLinearSampler(device: GPUDevice, label: string): GPUSampler {
  return device.createSampler({
    label,
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
}

export interface BrushComputeUniformParams {
  bbox: BoundingBox;
  canvasWidth: number;
  canvasHeight: number;
  dabCount: number;
  hasPattern: boolean;
  patternTexture: GPUTexture | null;
  patternSettings: GPUPatternSettings | null;
  noiseEnabled: boolean;
  noiseStrength: number;
  noiseScale: number;
  noiseSizeJitter: number;
  noiseDensityJitter: number;
  binOriginX?: number;
  binOriginY?: number;
  binGridCols?: number;
  binningEnabled?: boolean;
}

/**
 * Write 112-byte Compute Brush Uniforms (fits within 128-byte aligned stride).
 * Shared layout between computeBrush.wgsl and computeTextureBrush.wgsl.
 */
export function writeBrushComputeUniformData(
  view: DataView,
  byteOffset: number,
  params: BrushComputeUniformParams
): void {
  const {
    bbox,
    canvasWidth,
    canvasHeight,
    dabCount,
    hasPattern,
    patternTexture,
    patternSettings,
    noiseEnabled,
    noiseStrength,
    noiseScale,
    noiseSizeJitter,
    noiseDensityJitter,
    binOriginX = 0,
    binOriginY = 0,
    binGridCols = 1,
    binningEnabled = false,
  } = params;

  // Block 0: Bounding Box (bytes 0..15)
  view.setUint32(byteOffset + 0, bbox.x, true);
  view.setUint32(byteOffset + 4, bbox.y, true);
  view.setUint32(byteOffset + 8, bbox.width, true);
  view.setUint32(byteOffset + 12, bbox.height, true);

  // Block 1: Canvas & Dab Count (bytes 16..31)
  view.setUint32(byteOffset + 16, canvasWidth, true);
  view.setUint32(byteOffset + 20, canvasHeight, true);
  view.setUint32(byteOffset + 24, dabCount, true);
  view.setUint32(byteOffset + 28, 1, true); // Fixed linear mode

  // Block 2 & 3: Pattern Settings (bytes 32..63)
  if (hasPattern && patternSettings && patternTexture) {
    view.setUint32(byteOffset + 32, 1, true);
    view.setUint32(byteOffset + 36, patternSettings.invert ? 1 : 0, true);
    view.setUint32(byteOffset + 40, PATTERN_BLEND_MODE_IDS[patternSettings.mode] ?? 0, true);
    view.setFloat32(byteOffset + 44, patternSettings.scale, true);
    view.setFloat32(byteOffset + 48, patternSettings.brightness, true);
    view.setFloat32(byteOffset + 52, patternSettings.contrast, true);
    view.setFloat32(byteOffset + 56, patternSettings.depth, true);
    view.setUint32(byteOffset + 60, patternSettings.textureEachTip ? 1 : 0, true);
    view.setFloat32(byteOffset + 64, patternTexture.width, true);
    view.setFloat32(byteOffset + 68, patternTexture.height, true);
  } else {
    view.setUint32(byteOffset + 32, 0, true);
    view.setUint32(byteOffset + 36, 0, true);
    view.setUint32(byteOffset + 40, 0, true);
    view.setFloat32(byteOffset + 44, 100.0, true);
    view.setFloat32(byteOffset + 48, 0.0, true);
    view.setFloat32(byteOffset + 52, 0.0, true);
    view.setFloat32(byteOffset + 56, 0.0, true);
    view.setUint32(byteOffset + 60, 0, true);
    view.setFloat32(byteOffset + 64, 0, true);
    view.setFloat32(byteOffset + 68, 0, true);
  }

  // Block 4: Noise (bytes 72..95)
  view.setUint32(byteOffset + 72, noiseEnabled ? 1 : 0, true);
  view.setFloat32(byteOffset + 76, noiseEnabled ? noiseStrength : 0.0, true);
  view.setFloat32(byteOffset + 80, noiseEnabled ? noiseScale : 100.0, true);
  view.setFloat32(byteOffset + 84, noiseEnabled ? noiseSizeJitter : 0.0, true);
  view.setFloat32(byteOffset + 88, noiseEnabled ? noiseDensityJitter : 0.0, true);
  view.setFloat32(byteOffset + 92, 0.0, true);

  // Block 5: 128x128 Tile Binning (bytes 96..111)
  view.setUint32(byteOffset + 96, binOriginX, true);
  view.setUint32(byteOffset + 100, binOriginY, true);
  view.setUint32(byteOffset + 104, Math.max(1, binGridCols), true);
  view.setUint32(byteOffset + 108, binningEnabled ? 1 : 0, true);
}
