import type { GPURenderScaleMode } from '@/stores/settings';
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

export { compositeStrokePixel } from '@/utils/strokeBufferHelpers';
