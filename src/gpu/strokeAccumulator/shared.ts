import type { GPURenderScaleMode } from '@/stores/settings';
import type { StrokeCompositeMode } from '@/gpu/types';
import type { Rect } from '@/utils/strokeBuffer';

const FLOAT16_TO_FLOAT32_LUT = new Float32Array(65536);
let float16LutReady = false;

function initializeFloat16Lut(): void {
  for (let i = 0; i < 65536; i += 1) {
    const sign = (i & 0x8000) !== 0 ? -1 : 1;
    const exponent = (i >> 10) & 0x1f;
    const mantissa = i & 0x03ff;
    let out = 0;
    if (exponent === 0) {
      out = mantissa === 0 ? 0 : sign * 2 ** -14 * (mantissa / 1024);
    } else if (exponent === 0x1f) {
      out = mantissa === 0 ? sign * Infinity : Number.NaN;
    } else {
      out = sign * 2 ** (exponent - 15) * (1 + mantissa / 1024);
    }
    FLOAT16_TO_FLOAT32_LUT[i] = out;
  }
}

export function decodeFloat16(value: number): number {
  if (!float16LutReady) {
    initializeFloat16Lut();
    float16LutReady = true;
  }
  return FLOAT16_TO_FLOAT32_LUT[value & 0xffff] ?? 0;
}

export const AUTO_DOWNSAMPLE_HALF_SCALE_THRESHOLD_PX = 300;
export const AUTO_DOWNSAMPLE_QUARTER_SCALE_THRESHOLD_PX = 2000;

export interface AutoDownsampleDecisionInput {
  mode: GPURenderScaleMode;
  brushSize: number;
  brushHardness: number;
  hasTextureMainTip: boolean;
}

export function resolveAutoRenderScale({
  mode,
  brushSize,
  brushHardness,
  hasTextureMainTip,
}: AutoDownsampleDecisionInput): 1 | 0.5 | 0.25 {
  if (mode !== 'auto') return 1;
  if (brushSize <= AUTO_DOWNSAMPLE_HALF_SCALE_THRESHOLD_PX) return 1;
  if (!hasTextureMainTip && brushHardness >= 70) return 1;
  return brushSize > AUTO_DOWNSAMPLE_QUARTER_SCALE_THRESHOLD_PX ? 0.25 : 0.5;
}

export function computeAutoDownsampleDecision(input: AutoDownsampleDecisionInput): boolean {
  return resolveAutoRenderScale(input) < 1;
}

export function hasStrokeAccumulatorRect(rect: Rect): boolean {
  return rect.right > rect.left && rect.bottom > rect.top;
}

export function compositeStrokePixel(args: {
  dstR: number;
  dstG: number;
  dstB: number;
  dstAlpha: number;
  srcR: number;
  srcG: number;
  srcB: number;
  srcAlpha: number;
  mode: StrokeCompositeMode;
}): { r: number; g: number; b: number; alpha: number } {
  const { dstR, dstG, dstB, dstAlpha, srcR, srcG, srcB, srcAlpha, mode } = args;
  if (mode === 'erase') {
    return { r: dstR, g: dstG, b: dstB, alpha: dstAlpha * (1 - srcAlpha) };
  }
  const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
  if (outAlpha <= 0) {
    return { r: 0, g: 0, b: 0, alpha: 0 };
  }
  return {
    r: (srcR * srcAlpha + dstR * dstAlpha * (1 - srcAlpha)) / outAlpha,
    g: (srcG * srcAlpha + dstG * dstAlpha * (1 - srcAlpha)) / outAlpha,
    b: (srcB * srcAlpha + dstB * dstAlpha * (1 - srcAlpha)) / outAlpha,
    alpha: outAlpha,
  };
}
