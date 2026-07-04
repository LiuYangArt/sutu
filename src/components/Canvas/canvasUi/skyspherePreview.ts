export interface SkyspherePreviewAngles {
  yaw: number;
  pitch: number;
}

export const SKYSPHERE_PREVIEW_FOV_DEGREES = 55;

const CPU_FALLBACK_SOURCE_MAX_WIDTH = 1024;
const CPU_FALLBACK_TARGET_MAX_WIDTH = 960;
const HALF_PI = Math.PI / 2;
const FULL_TURN = Math.PI * 2;

interface SourceCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function positiveModulo(value: number, modulo: number): number {
  const result = value % modulo;
  return result < 0 ? result + modulo : result;
}

function resolveSourceCrop(
  source: HTMLCanvasElement,
  documentWidth: number,
  documentHeight: number
): SourceCrop {
  const sourceWidth = Math.max(1, source.width);
  const sourceHeight = Math.max(1, source.height);
  const cropWidth = Math.min(Math.max(1, documentWidth), sourceWidth);
  const cropHeight = Math.min(Math.max(1, documentHeight), sourceHeight);
  return {
    x: Math.max(0, Math.floor((sourceWidth - cropWidth) / 2)),
    y: Math.max(0, Math.floor((sourceHeight - cropHeight) / 2)),
    width: cropWidth,
    height: cropHeight,
  };
}

function resolvePreviewSize(
  width: number,
  height: number,
  maxWidth: number
): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const previewWidth = Math.min(maxWidth, safeWidth);
  return {
    width: previewWidth,
    height: Math.max(1, Math.round((previewWidth * safeHeight) / safeWidth)),
  };
}

function getScratchCanvas(): HTMLCanvasElement {
  return document.createElement('canvas');
}

function readBilinearPixel(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number,
  target: Uint8ClampedArray,
  targetIndex: number
): void {
  const sourceX = positiveModulo(u, 1) * width - 0.5;
  const sourceY = clamp(v, 0, 1) * (height - 1);
  const x0 = positiveModulo(Math.floor(sourceX), width);
  const x1 = (x0 + 1) % width;
  const y0 = clamp(Math.floor(sourceY), 0, height - 1);
  const y1 = clamp(y0 + 1, 0, height - 1);
  const tx = sourceX - Math.floor(sourceX);
  const ty = sourceY - y0;

  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;

  for (let channel = 0; channel < 4; channel += 1) {
    const c00 = source[i00 + channel] ?? 0;
    const c10 = source[i10 + channel] ?? 0;
    const c01 = source[i01 + channel] ?? 0;
    const c11 = source[i11 + channel] ?? 0;
    const top = c00 * (1 - tx) + c10 * tx;
    const bottom = c01 * (1 - tx) + c11 * tx;
    target[targetIndex + channel] = Math.round(top * (1 - ty) + bottom * ty);
  }
}

export function clampSkyspherePitch(pitch: number): number {
  return clamp(pitch, -HALF_PI + 0.01, HALF_PI - 0.01);
}

export function renderSkyspherePreview(params: {
  source: HTMLCanvasElement;
  target: HTMLCanvasElement;
  documentWidth: number;
  documentHeight: number;
  angles: SkyspherePreviewAngles;
}): void {
  const { source, target, documentWidth, documentHeight, angles } = params;
  if (documentWidth <= 0 || documentHeight <= 0 || source.width <= 0 || source.height <= 0) {
    return;
  }

  const crop = resolveSourceCrop(source, documentWidth, documentHeight);
  const sampleSize = resolvePreviewSize(crop.width, crop.height, CPU_FALLBACK_SOURCE_MAX_WIDTH);
  const scratch = getScratchCanvas();
  scratch.width = sampleSize.width;
  scratch.height = sampleSize.height;
  const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
  const targetCtx = target.getContext('2d');
  if (!scratchCtx || !targetCtx) return;

  scratchCtx.clearRect(0, 0, sampleSize.width, sampleSize.height);
  scratchCtx.drawImage(
    source,
    crop.x,
    crop.y,
    crop.width,
    crop.height,
    0,
    0,
    sampleSize.width,
    sampleSize.height
  );

  const previewSize = resolvePreviewSize(
    documentWidth,
    documentHeight,
    CPU_FALLBACK_TARGET_MAX_WIDTH
  );
  if (target.width !== previewSize.width) target.width = previewSize.width;
  if (target.height !== previewSize.height) target.height = previewSize.height;

  const sourceImage = scratchCtx.getImageData(0, 0, sampleSize.width, sampleSize.height);
  const targetImage = targetCtx.createImageData(previewSize.width, previewSize.height);
  const aspect = previewSize.width / previewSize.height;
  const tanHalfFovY = Math.tan((SKYSPHERE_PREVIEW_FOV_DEGREES * Math.PI) / 360);
  const cosYaw = Math.cos(angles.yaw);
  const sinYaw = Math.sin(angles.yaw);
  const cosPitch = Math.cos(angles.pitch);
  const sinPitch = Math.sin(angles.pitch);

  for (let y = 0; y < previewSize.height; y += 1) {
    const py = (1 - ((y + 0.5) / previewSize.height) * 2) * tanHalfFovY;
    for (let x = 0; x < previewSize.width; x += 1) {
      const px = (((x + 0.5) / previewSize.width) * 2 - 1) * tanHalfFovY * aspect;
      const length = Math.hypot(px, py, 1);
      const localX = px / length;
      const localY = py / length;
      const localZ = 1 / length;

      const pitchedY = localY * cosPitch - localZ * sinPitch;
      const pitchedZ = localY * sinPitch + localZ * cosPitch;
      const worldX = localX * cosYaw + pitchedZ * sinYaw;
      const worldZ = -localX * sinYaw + pitchedZ * cosYaw;
      const worldY = pitchedY;

      const u = Math.atan2(worldX, worldZ) / FULL_TURN + 0.5;
      const v = Math.acos(clamp(worldY, -1, 1)) / Math.PI;
      readBilinearPixel(
        sourceImage.data,
        sampleSize.width,
        sampleSize.height,
        u,
        v,
        targetImage.data,
        (y * previewSize.width + x) * 4
      );
    }
  }

  targetCtx.putImageData(targetImage, 0, 0);
}
