import type { AiSelectionRegion } from '@/types/ai';

export interface ImgInputPreprocessOptions {
  maxSize: number;
  quality: number;
  payloadSoftLimitBytes: number;
  selectionRegion?: AiSelectionRegion | null;
}

export interface ImgInputPreprocessResult {
  webpDataUrl: string;
  fallbackPngDataUrl: string;
  width: number;
  height: number;
  estimatedBytes: number;
  usedQuality: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const marker = 'base64,';
  const idx = dataUrl.indexOf(marker);
  if (idx < 0) return 0;
  const base64 = dataUrl.slice(idx + marker.length).replace(/\s+/g, '');
  if (!base64) return 0;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

export function resolveConstrainedSize(
  width: number,
  height: number,
  maxSize: number
): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const safeMax = Math.max(1, Math.round(maxSize));
  const longEdge = Math.max(safeWidth, safeHeight);
  if (longEdge <= safeMax) {
    return { width: safeWidth, height: safeHeight };
  }
  const scale = safeMax / longEdge;
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}

export function buildQualityCandidates(inputQuality: number): number[] {
  const normalized = clamp(Math.round(inputQuality), 40, 95);
  const chain = [normalized, 80, 70, 60];
  const deduped: number[] = [];
  for (const quality of chain) {
    if (!deduped.includes(quality)) {
      deduped.push(quality);
    }
  }
  return deduped;
}

function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Failed to decode image input.'));
    image.src = dataUrl;
  });
}

function cropRegionToSafeBounds(
  imageWidth: number,
  imageHeight: number,
  selectionRegion?: AiSelectionRegion | null
): { x: number; y: number; width: number; height: number } {
  if (!selectionRegion || selectionRegion.width <= 0 || selectionRegion.height <= 0) {
    return {
      x: 0,
      y: 0,
      width: imageWidth,
      height: imageHeight,
    };
  }
  const x = clamp(Math.round(selectionRegion.x), 0, Math.max(imageWidth - 1, 0));
  const y = clamp(Math.round(selectionRegion.y), 0, Math.max(imageHeight - 1, 0));
  const maxWidth = Math.max(1, imageWidth - x);
  const maxHeight = Math.max(1, imageHeight - y);
  const width = clamp(Math.round(selectionRegion.width), 1, maxWidth);
  const height = clamp(Math.round(selectionRegion.height), 1, maxHeight);
  return { x, y, width, height };
}

function drawSourceRegion(
  image: HTMLImageElement,
  region: { x: number; y: number; width: number; height: number }
) {
  const canvas = document.createElement('canvas');
  canvas.width = region.width;
  canvas.height = region.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }
  ctx.drawImage(
    image,
    region.x,
    region.y,
    region.width,
    region.height,
    0,
    0,
    region.width,
    region.height
  );
  return canvas;
}

function resizeCanvas(source: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

function encodeCanvas(
  canvas: HTMLCanvasElement,
  quality: number
): { dataUrl: string; bytes: number } {
  const normalizedQuality = clamp(quality, 40, 95) / 100;
  const dataUrl = canvas.toDataURL('image/webp', normalizedQuality);
  return {
    dataUrl,
    bytes: estimateDataUrlBytes(dataUrl),
  };
}

export async function preprocessImg2ImgInput(
  sourceDataUrl: string,
  options: ImgInputPreprocessOptions
): Promise<ImgInputPreprocessResult> {
  const image = await loadImageFromDataUrl(sourceDataUrl);
  const region = cropRegionToSafeBounds(image.width, image.height, options.selectionRegion);
  const sourceCanvas = drawSourceRegion(image, region);

  const constrained = resolveConstrainedSize(
    sourceCanvas.width,
    sourceCanvas.height,
    options.maxSize
  );
  let workingCanvas = resizeCanvas(sourceCanvas, constrained.width, constrained.height);

  const qualityCandidates = buildQualityCandidates(options.quality);
  let bestDataUrl = '';
  let bestBytes = Number.POSITIVE_INFINITY;
  let bestQuality = qualityCandidates[qualityCandidates.length - 1] ?? 60;

  const payloadSoftLimitBytes = Math.max(256_000, Math.round(options.payloadSoftLimitBytes));
  for (const quality of qualityCandidates) {
    const encoded = encodeCanvas(workingCanvas, quality);
    bestDataUrl = encoded.dataUrl;
    bestBytes = encoded.bytes;
    bestQuality = quality;
    if (encoded.bytes <= payloadSoftLimitBytes) {
      break;
    }
  }

  if (bestBytes > payloadSoftLimitBytes) {
    const scaledWidth = Math.max(1, Math.round(workingCanvas.width * 0.85));
    const scaledHeight = Math.max(1, Math.round(workingCanvas.height * 0.85));
    workingCanvas = resizeCanvas(workingCanvas, scaledWidth, scaledHeight);
    const encoded = encodeCanvas(workingCanvas, bestQuality);
    bestDataUrl = encoded.dataUrl;
    bestBytes = encoded.bytes;
  }

  const fallbackPngDataUrl = workingCanvas.toDataURL('image/png');
  return {
    webpDataUrl: bestDataUrl,
    fallbackPngDataUrl,
    width: workingCanvas.width,
    height: workingCanvas.height,
    estimatedBytes: bestBytes,
    usedQuality: bestQuality,
  };
}
