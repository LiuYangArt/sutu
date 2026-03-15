import type { Rect } from '@/utils/strokeBuffer';
import { calculateEffectiveRadius } from '@/gpu/types';
import type {
  BoundingBox,
  DabInstanceData,
  GPUPatternSettings,
  StrokeCompositeMode,
  TextureDabInstanceData,
} from '@/gpu/types';
import { compositeStrokePixel } from './shared';

export function rectFromBbox(
  bbox: { x: number; y: number; width: number; height: number },
  scale: number
): Rect {
  const invScale = scale > 0 ? 1 / scale : 1;
  return {
    left: bbox.x * invScale,
    top: bbox.y * invScale,
    right: (bbox.x + bbox.width) * invScale,
    bottom: (bbox.y + bbox.height) * invScale,
  };
}

export function computeDabsBoundingBox(
  dabs: DabInstanceData[],
  canvasWidth: number,
  canvasHeight: number
): BoundingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const dab of dabs) {
    const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
    minX = Math.min(minX, dab.x - effectiveRadius);
    minY = Math.min(minY, dab.y - effectiveRadius);
    maxX = Math.max(maxX, dab.x + effectiveRadius);
    maxY = Math.max(maxY, dab.y + effectiveRadius);
  }

  const margin = 2;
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

export function computeTextureEffectiveRadius(
  diameter: number,
  roundness: number,
  texWidth: number,
  texHeight: number
): number {
  const safeDiameter = Math.max(1, diameter);
  const safeRoundness = Math.max(0.01, Math.min(1, roundness));
  const texAspect = texHeight > 0 ? texWidth / texHeight : 1.0;

  let halfWidth: number;
  let halfHeight: number;
  if (texAspect >= 1.0) {
    halfWidth = safeDiameter / 2;
    halfHeight = halfWidth / texAspect;
  } else {
    halfHeight = safeDiameter / 2;
    halfWidth = halfHeight * texAspect;
  }

  halfHeight *= safeRoundness;
  return Math.sqrt(halfWidth * halfWidth + halfHeight * halfHeight);
}

export function computeTextureDabsBoundingBox(
  dabs: TextureDabInstanceData[],
  canvasWidth: number,
  canvasHeight: number
): BoundingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const dab of dabs) {
    const effectiveRadius = computeTextureEffectiveRadius(
      dab.size,
      dab.roundness,
      dab.texWidth,
      dab.texHeight
    );
    minX = Math.min(minX, dab.x - effectiveRadius);
    minY = Math.min(minY, dab.y - effectiveRadius);
    maxX = Math.max(maxX, dab.x + effectiveRadius);
    maxY = Math.max(maxY, dab.y + effectiveRadius);
  }

  const margin = 2;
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

export function mapDualBlendMode(mode: string): number {
  switch (mode) {
    case 'multiply':
      return 0;
    case 'darken':
      return 1;
    case 'overlay':
      return 2;
    case 'colorDodge':
      return 3;
    case 'colorBurn':
      return 4;
    case 'linearBurn':
      return 5;
    case 'hardMix':
      return 6;
    case 'linearHeight':
      return 7;
    default:
      return 0;
  }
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

export function normalizeNoiseSize(value: number | undefined): number {
  if (!Number.isFinite(value)) return 80;
  const clampedPercent = Math.max(1, Math.min(100, value as number));
  return (clampedPercent / 100) * 80;
}

export function normalizeNoiseJitter(value: number | undefined): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, (value as number) / 100));
}

export function extractPatternSettings(
  settings?: import('@/components/BrushPanel/types').TextureSettings | null
): GPUPatternSettings | null {
  if (!settings || !settings.patternId) {
    return null;
  }
  return {
    patternId: settings.patternId,
    scale: settings.scale,
    brightness: settings.brightness,
    contrast: settings.contrast,
    depth: settings.depth,
    invert: settings.invert,
    mode: settings.mode,
    textureEachTip: settings.textureEachTip,
  };
}

export function hasPatternSettingsChanged(
  current: GPUPatternSettings | null,
  next: GPUPatternSettings | null
): boolean {
  if (!current && !next) return false;
  if (!current || !next) return true;
  return (
    current.patternId !== next.patternId ||
    current.scale !== next.scale ||
    current.brightness !== next.brightness ||
    current.contrast !== next.contrast ||
    current.depth !== next.depth ||
    current.invert !== next.invert ||
    current.mode !== next.mode ||
    current.textureEachTip !== next.textureEachTip
  );
}

export function resolveClampedDirtyRect(dirtyRect: Rect, width: number, height: number): Rect {
  return {
    left: Math.floor(Math.max(0, dirtyRect.left)),
    top: Math.floor(Math.max(0, dirtyRect.top)),
    right: Math.ceil(Math.min(width, dirtyRect.right)),
    bottom: Math.ceil(Math.min(height, dirtyRect.bottom)),
  };
}

export function compositePreviewToLayer(args: {
  previewCanvas: HTMLCanvasElement;
  previewCtx: CanvasRenderingContext2D;
  layerCtx: CanvasRenderingContext2D;
  dirtyRect: Rect;
  width: number;
  height: number;
  opacity: number;
  compositeMode: StrokeCompositeMode;
  selectionMask: ImageData | null;
}): void {
  const rect = resolveClampedDirtyRect(args.dirtyRect, args.width, args.height);
  const rectWidth = rect.right - rect.left;
  const rectHeight = rect.bottom - rect.top;
  if (rectWidth <= 0 || rectHeight <= 0) return;

  if (!args.selectionMask) {
    const clampedOpacity = Math.max(0, Math.min(1, args.opacity));
    if (clampedOpacity <= 0) return;
    args.layerCtx.save();
    args.layerCtx.globalCompositeOperation =
      args.compositeMode === 'erase' ? 'destination-out' : 'source-over';
    args.layerCtx.globalAlpha = clampedOpacity;
    args.layerCtx.drawImage(
      args.previewCanvas,
      rect.left,
      rect.top,
      rectWidth,
      rectHeight,
      rect.left,
      rect.top,
      rectWidth,
      rectHeight
    );
    args.layerCtx.restore();
    return;
  }

  const strokeData = args.previewCtx.getImageData(rect.left, rect.top, rectWidth, rectHeight);
  const layerData = args.layerCtx.getImageData(rect.left, rect.top, rectWidth, rectHeight);

  for (let i = 0; i < strokeData.data.length; i += 4) {
    const strokeR = strokeData.data[i]!;
    const strokeG = strokeData.data[i + 1]!;
    const strokeB = strokeData.data[i + 2]!;
    const strokeA = strokeData.data[i + 3]! / 255;
    if (strokeA < 0.001) continue;

    const pixelIndex = i / 4;
    const localX = pixelIndex % rectWidth;
    const localY = Math.floor(pixelIndex / rectWidth);
    const globalX = rect.left + localX;
    const globalY = rect.top + localY;
    if (
      globalX < 0 ||
      globalX >= args.selectionMask.width ||
      globalY < 0 ||
      globalY >= args.selectionMask.height
    ) {
      continue;
    }

    const maskIdx = (globalY * args.selectionMask.width + globalX) * 4 + 3;
    const maskAlpha = args.selectionMask.data[maskIdx] ?? 0;
    if (maskAlpha === 0) continue;
    const srcAlpha = strokeA * args.opacity * (maskAlpha / 255);

    const out = compositeStrokePixel({
      dstR: layerData.data[i]!,
      dstG: layerData.data[i + 1]!,
      dstB: layerData.data[i + 2]!,
      dstAlpha: layerData.data[i + 3]! / 255,
      srcR: strokeR,
      srcG: strokeG,
      srcB: strokeB,
      srcAlpha,
      mode: args.compositeMode,
    });

    layerData.data[i] = Math.round(Math.max(0, Math.min(255, out.r)));
    layerData.data[i + 1] = Math.round(Math.max(0, Math.min(255, out.g)));
    layerData.data[i + 2] = Math.round(Math.max(0, Math.min(255, out.b)));
    layerData.data[i + 3] = Math.round(Math.max(0, Math.min(255, out.alpha * 255)));
  }

  args.layerCtx.putImageData(layerData, rect.left, rect.top);
}
