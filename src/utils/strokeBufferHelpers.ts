import type { TextureSettings } from '@/components/BrushPanel/types';
import type { BrushTexture, DualBlendMode, DualBrushSettings } from '@/stores/tool';
import { applyScatter } from './scatterDynamics';
import { NOISE_PATTERN_ID } from './noiseTexture';
import type { PatternData } from './patternManager';
import { calculateTextureInfluence } from './textureRendering';
import type { Rect } from './strokeBuffer';
import type { DabParams } from './strokeDabParams';

import { tonePixel, type StrokeCompositeMode } from './toneStroke';
export type { StrokeCompositeMode } from './toneStroke';

type SelectionStateLike = {
  hasSelection: boolean;
  selectionMask: ImageData | null;
  isPointInSelection: (x: number, y: number) => boolean;
};

type SecondaryMaskCacheLike = {
  needsUpdate: (params: {
    size: number;
    hardness: number;
    roundness: number;
    angle: number;
  }) => boolean;
  generateMask: (params: {
    size: number;
    hardness: number;
    roundness: number;
    angle: number;
  }) => void;
  stampToMask: (
    targetMask: Float32Array,
    targetWidth: number,
    targetHeight: number,
    centerX: number,
    centerY: number,
    intensity: number
  ) => void;
};

type SecondaryTextureMaskCacheLike = {
  setTextureSync: (texture: BrushTexture) => boolean;
  setTexture: (texture: BrushTexture) => Promise<void>;
  needsUpdate: (params: { size: number; roundness: number; angle: number }) => boolean;
  generateMask: (params: { size: number; roundness: number; angle: number }) => void;
  stampToMask: (
    targetMask: Float32Array,
    targetWidth: number,
    targetHeight: number,
    centerX: number,
    centerY: number,
    intensity: number
  ) => void;
};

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

  if (typeof mode === 'object') return tonePixel(dstR, dstG, dstB, dstAlpha, srcAlpha, mode);
  if (mode === 'erase') {
    return {
      r: dstR,
      g: dstG,
      b: dstB,
      alpha: dstAlpha * (1 - srcAlpha),
    };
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

function clampNoiseScalePercent(scale: number): number {
  if (!Number.isFinite(scale)) return 100;
  return Math.max(1, Math.min(100, scale));
}

function mapNoiseScalePercentToLegacyScale(percent: number): number {
  return (percent / 100) * 80;
}

function clampNoiseJitter(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function hash01(x: number, y: number, salt: number): number {
  const v = Math.sin(x * 12.9898 + y * 78.233 + salt * 37.719) * 43758.5453123;
  return v - Math.floor(v);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function blendDual(primary: number, secondary: number, mode: DualBlendMode): number {
  const s = clamp01(secondary);
  const p = clamp01(primary);

  switch (mode) {
    case 'multiply':
      return p * s;
    case 'darken':
      return Math.min(p, s);
    case 'overlay':
      return p < 0.5 ? 2.0 * p * s : 1.0 - 2.0 * (1.0 - p) * (1.0 - s);
    case 'colorDodge':
      return s >= 1.0 ? 1.0 : Math.min(1.0, p / (1.0 - s));
    case 'colorBurn':
      return s <= 0 ? 0 : Math.max(0, 1.0 - (1.0 - p) / s);
    case 'linearBurn':
      return Math.max(0, p + s - 1.0);
    case 'hardMix':
      return Math.max(0, Math.min(1, 3.0 * p - 2.0 * (1.0 - s)));
    case 'linearHeight':
      return Math.max(0, Math.min(1, Math.max((1.0 - s) * 10.0 * p, 10.0 * p - s)));
    default:
      return p * s;
  }
}

export function createNoiseTextureSettings(params: DabParams): TextureSettings {
  const baseScalePercent = clampNoiseScalePercent(params.noiseSize ?? 100);
  const baseScale = mapNoiseScalePercentToLegacyScale(baseScalePercent);
  const sizeJitter = clampNoiseJitter(params.noiseSizeJitter ?? 0) / 100;
  const densityJitter = clampNoiseJitter(params.noiseDensityJitter ?? 0) / 100;

  const sizeSigned = hash01(params.x, params.y, 0.37) * 2 - 1;
  const densitySigned = hash01(params.x, params.y, 1.73) * 2 - 1;

  const jitteredScale = Math.max(0.1, Math.min(1000, baseScale * (1 + sizeSigned * sizeJitter)));
  const jitteredContrast = densitySigned * densityJitter * 50;

  return {
    patternId: NOISE_PATTERN_ID,
    scale: jitteredScale,
    brightness: 0,
    contrast: jitteredContrast,
    textureEachTip: false,
    mode: 'overlay',
    depth: 100,
    minimumDepth: 0,
    depthJitter: 0,
    invert: false,
    depthControl: 0,
  };
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!result) {
    return { r: 0, g: 0, b: 0 };
  }

  return {
    r: parseInt(result[1]!, 16),
    g: parseInt(result[2]!, 16),
    b: parseInt(result[3]!, 16),
  };
}

export function applyTextureBlendStrokeLevel(args: {
  regionData: ImageData;
  left: number;
  top: number;
  width: number;
  height: number;
  settings: TextureSettings | null;
  pattern: PatternData | null;
}): void {
  const { regionData, left, top, width, height, settings, pattern } = args;
  if (!settings || !pattern || settings.textureEachTip) return;

  const depth = clamp01(settings.depth / 100);
  if (depth <= 0.001) return;

  const data = regionData.data;
  for (let py = 0; py < height; py++) {
    const y = top + py;
    const rowStart = py * width * 4;
    for (let px = 0; px < width; px++) {
      const x = left + px;
      const alphaIdx = rowStart + px * 4 + 3;
      const baseAlpha = (data[alphaIdx] ?? 0) / 255;
      if (baseAlpha <= 0.001) continue;
      const multiplier = calculateTextureInfluence(
        x,
        y,
        settings,
        pattern,
        depth,
        baseAlpha,
        baseAlpha
      );
      data[alphaIdx] = Math.round(clamp01(baseAlpha * multiplier) * 255);
    }
  }
}

export function applyDualBrushBlend(args: {
  regionData: ImageData;
  left: number;
  top: number;
  width: number;
  height: number;
  canvasWidth: number;
  primaryMaskAccumulator: Float32Array | null;
  dualMaskAccumulator: Float32Array | null;
  dualBrushMode: DualBlendMode | null;
}): void {
  const {
    regionData,
    left,
    top,
    width,
    height,
    canvasWidth,
    primaryMaskAccumulator,
    dualMaskAccumulator,
    dualBrushMode,
  } = args;
  if (!primaryMaskAccumulator || !dualMaskAccumulator || !dualBrushMode) {
    return;
  }

  const data = regionData.data;
  for (let py = 0; py < height; py++) {
    const y = top + py;
    const rowStart = y * canvasWidth + left;
    const dataRowStart = py * width * 4;
    for (let px = 0; px < width; px++) {
      const idx = rowStart + px;
      const alphaIdx = dataRowStart + px * 4 + 3;
      const primaryVal = primaryMaskAccumulator[idx] ?? 0;
      const secondaryVal = dualMaskAccumulator[idx] ?? 0;
      if (primaryVal < 0.001 && secondaryVal < 0.001) continue;

      const blendedAlpha = blendDual(primaryVal, secondaryVal, dualBrushMode);
      if (primaryVal > 0.001) {
        const scale = blendedAlpha / primaryVal;
        const currentAlpha = data[alphaIdx] ?? 0;
        data[alphaIdx] = Math.round(Math.min(255, currentAlpha * scale));
      }
    }
  }
}

export function applyWetEdgeEffect(args: {
  regionData: ImageData;
  wetEdgeLut: Uint8Array;
  wetEdgeLutValid: boolean;
}): void {
  const { regionData, wetEdgeLut, wetEdgeLutValid } = args;
  if (!wetEdgeLutValid) return;

  const data = regionData.data;
  for (let i = 0; i < data.length; i += 4) {
    const originalAlpha = data[i + 3]!;
    if (originalAlpha < 1) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 0;
      continue;
    }
    data[i + 3] = wetEdgeLut[originalAlpha]!;
  }
}

export function resolveSelectionWeightAt(args: {
  selectionState: SelectionStateLike;
  selectionMask: ImageData | null;
  hasSelectionPathFallback: boolean;
  globalX: number;
  globalY: number;
}): number {
  const { selectionState, selectionMask, hasSelectionPathFallback, globalX, globalY } = args;

  if (selectionMask) {
    if (
      globalX < 0 ||
      globalX >= selectionMask.width ||
      globalY < 0 ||
      globalY >= selectionMask.height
    ) {
      return 0;
    }
    const maskIdx = (globalY * selectionMask.width + globalX) * 4 + 3;
    return (selectionMask.data[maskIdx] ?? 0) / 255;
  }

  if (hasSelectionPathFallback) {
    return selectionState.isPointInSelection(globalX + 0.5, globalY + 0.5) ? 1 : 0;
  }

  return 1;
}

export function compositeStrokeRegionToLayer(args: {
  strokeData: ImageData;
  layerData: ImageData;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  opacity: number;
  compositeMode: StrokeCompositeMode;
  selectionState: SelectionStateLike;
  selectionMask: ImageData | null;
  hasSelectionPathFallback: boolean;
}): void {
  const {
    strokeData,
    layerData,
    rectLeft,
    rectTop,
    rectWidth,
    opacity,
    compositeMode,
    selectionState,
    selectionMask,
    hasSelectionPathFallback,
  } = args;
  const opacityFloat = clamp01(opacity);

  for (let i = 0; i < strokeData.data.length; i += 4) {
    const strokeAlpha = strokeData.data[i + 3] ?? 0;
    if (strokeAlpha === 0) continue;

    const pixelIndex = i / 4;
    const localX = pixelIndex % rectWidth;
    const localY = Math.floor(pixelIndex / rectWidth);
    const globalX = rectLeft + localX;
    const globalY = rectTop + localY;

    const selectionWeight = resolveSelectionWeightAt({
      selectionState,
      selectionMask,
      hasSelectionPathFallback,
      globalX,
      globalY,
    });
    if (selectionWeight <= 0) continue;

    const scaledAlpha = strokeAlpha * opacityFloat * selectionWeight;
    if (scaledAlpha <= 0) continue;
    const srcAlpha = scaledAlpha / 255;

    const out = compositeStrokePixel({
      dstR: layerData.data[i] ?? 0,
      dstG: layerData.data[i + 1] ?? 0,
      dstB: layerData.data[i + 2] ?? 0,
      dstAlpha: (layerData.data[i + 3] ?? 0) / 255,
      srcR: strokeData.data[i] ?? 0,
      srcG: strokeData.data[i + 1] ?? 0,
      srcB: strokeData.data[i + 2] ?? 0,
      srcAlpha,
      mode: compositeMode,
    });

    layerData.data[i] = Math.round(Math.max(0, Math.min(255, out.r)));
    layerData.data[i + 1] = Math.round(Math.max(0, Math.min(255, out.g)));
    layerData.data[i + 2] = Math.round(Math.max(0, Math.min(255, out.b)));
    layerData.data[i + 3] = Math.round(Math.max(0, Math.min(255, out.alpha * 255)));
  }
}

export function stampSecondaryDabToDualAccumulator(args: {
  x: number;
  y: number;
  size: number;
  dualBrush: DualBrushSettings & { brushTexture?: BrushTexture };
  strokeAngle: number;
  random: () => number;
  width: number;
  height: number;
  dualMaskAccumulator: Float32Array | null;
  dualMaskAccumulatorDirty: Rect;
  secondaryMaskCache: SecondaryMaskCacheLike;
  secondaryTextureMaskCache: SecondaryTextureMaskCacheLike;
  roundnessHardPathThreshold: number;
  roundnessAaHardnessClamp: number;
}): {
  dualMaskAccumulator: Float32Array;
  dualMaskAccumulatorDirty: Rect;
} {
  const {
    x,
    y,
    size,
    dualBrush,
    strokeAngle,
    random,
    width,
    height,
    secondaryMaskCache,
    secondaryTextureMaskCache,
    roundnessHardPathThreshold,
    roundnessAaHardnessClamp,
  } = args;

  const dualMaskAccumulator =
    args.dualMaskAccumulator ?? new Float32Array(Math.max(1, width * height));
  const dualMaskAccumulatorDirty =
    args.dualMaskAccumulatorDirty.right > args.dualMaskAccumulatorDirty.left &&
    args.dualMaskAccumulatorDirty.bottom > args.dualMaskAccumulatorDirty.top
      ? { ...args.dualMaskAccumulatorDirty }
      : { left: width, top: height, right: 0, bottom: 0 };

  const effectiveSize = Math.max(1, size);
  const roundness = clamp01((dualBrush.roundness ?? 100) / 100);
  const clampedRoundness = Math.max(0.01, roundness);
  const isSquashedRoundness = clampedRoundness < roundnessHardPathThreshold;

  let scatterVal = dualBrush.scatter ?? 0;
  if (typeof scatterVal !== 'number') {
    const parsed = parseFloat(String(scatterVal));
    scatterVal = Number.isNaN(parsed) ? 0 : parsed;
  }

  const count = Math.max(1, dualBrush.count || 1);
  const scatterSettings = {
    scatter: scatterVal,
    scatterControl: 'off' as const,
    bothAxes: dualBrush.bothAxes,
    count,
    countControl: 'off' as const,
    countJitter: 0,
  };
  const scatteredPositions = applyScatter(
    {
      x,
      y,
      strokeAngle,
      diameter: effectiveSize,
      dynamics: {
        pressure: 1,
        tiltX: 0,
        tiltY: 0,
        rotation: 0,
        direction: 0,
        initialDirection: 0,
        fadeProgress: 0,
      },
    },
    scatterSettings,
    random
  );

  let useTexture = false;
  if (dualBrush.brushTexture) {
    useTexture = true;
    if (!secondaryTextureMaskCache.setTextureSync(dualBrush.brushTexture)) {
      void secondaryTextureMaskCache.setTexture(dualBrush.brushTexture);
      return { dualMaskAccumulator, dualMaskAccumulatorDirty };
    }
  }

  for (const pos of scatteredPositions) {
    const stampX = pos.x;
    const stampY = pos.y;
    const randomAngle = random() * 360;

    if (useTexture) {
      const texParams = {
        size: effectiveSize,
        roundness: clampedRoundness,
        angle: randomAngle,
      };
      if (secondaryTextureMaskCache.needsUpdate(texParams)) {
        secondaryTextureMaskCache.generateMask(texParams);
      }
      secondaryTextureMaskCache.stampToMask(
        dualMaskAccumulator,
        width,
        height,
        stampX,
        stampY,
        1.0
      );
    } else {
      const maskParams = {
        size: effectiveSize,
        hardness: isSquashedRoundness ? roundnessAaHardnessClamp : 1.0,
        roundness: clampedRoundness,
        angle: randomAngle,
      };
      if (secondaryMaskCache.needsUpdate(maskParams)) {
        secondaryMaskCache.generateMask(maskParams);
      }
      secondaryMaskCache.stampToMask(dualMaskAccumulator, width, height, stampX, stampY, 1.0);
    }

    const radius = effectiveSize / 2;
    dualMaskAccumulatorDirty.left = Math.min(
      dualMaskAccumulatorDirty.left,
      Math.floor(stampX - radius)
    );
    dualMaskAccumulatorDirty.top = Math.min(
      dualMaskAccumulatorDirty.top,
      Math.floor(stampY - radius)
    );
    dualMaskAccumulatorDirty.right = Math.max(
      dualMaskAccumulatorDirty.right,
      Math.ceil(stampX + radius)
    );
    dualMaskAccumulatorDirty.bottom = Math.max(
      dualMaskAccumulatorDirty.bottom,
      Math.ceil(stampY + radius)
    );
  }

  return { dualMaskAccumulator, dualMaskAccumulatorDirty };
}
