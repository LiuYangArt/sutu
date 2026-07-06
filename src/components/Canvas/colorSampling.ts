import type { EyedropperSampleSize } from '@/stores/tool';

interface ReadAverageColorFromContextParams {
  ctx: CanvasRenderingContext2D;
  x: number;
  y: number;
  width: number;
  height: number;
  sampleSize: EyedropperSampleSize;
}

export function readAverageColorFromContext({
  ctx,
  x,
  y,
  width,
  height,
  sampleSize,
}: ReadAverageColorFromContextParams): string | null {
  const radius = Math.floor(sampleSize / 2);
  const left = Math.max(0, x - radius);
  const top = Math.max(0, y - radius);
  const right = Math.min(width - 1, x + radius);
  const bottom = Math.min(height - 1, y + radius);
  const pixels = ctx.getImageData(left, top, right - left + 1, bottom - top + 1).data;
  let red = 0;
  let green = 0;
  let blue = 0;
  let alphaWeight = 0;

  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3] ?? 0;
    if (alpha <= 0) continue;
    red += (pixels[index] ?? 0) * alpha;
    green += (pixels[index + 1] ?? 0) * alpha;
    blue += (pixels[index + 2] ?? 0) * alpha;
    alphaWeight += alpha;
  }

  if (alphaWeight <= 0) return null;
  const r = Math.round(red / alphaWeight);
  const g = Math.round(green / alphaWeight);
  const b = Math.round(blue / alphaWeight);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b
    .toString(16)
    .padStart(2, '0')}`;
}
