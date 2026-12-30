import type { SelectionBounds } from '@/stores/selection';

const FEATHER_PASS_COUNT = 3;

function clampRadius(radiusPx: number): number {
  if (!Number.isFinite(radiusPx)) return 0;
  return Math.max(0, Math.round(radiusPx));
}

export function clampSelectionBoundsToMask(
  bounds: SelectionBounds,
  width: number,
  height: number,
  padding: number
): SelectionBounds | null {
  const left = Math.max(0, Math.floor(bounds.x) - padding);
  const top = Math.max(0, Math.floor(bounds.y) - padding);
  const right = Math.min(width, Math.ceil(bounds.x + bounds.width) + padding);
  const bottom = Math.min(height, Math.ceil(bounds.y + bounds.height) + padding);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function blurHorizontal(
  source: Uint8ClampedArray,
  target: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): void {
  const windowSize = radius * 2 + 1;
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x += 1) {
      if (x >= 0 && x < width) sum += source[rowOffset + x] ?? 0;
    }
    for (let x = 0; x < width; x += 1) {
      target[rowOffset + x] = Math.round(sum / windowSize);
      const leaving = x - radius;
      const entering = x + radius + 1;
      if (leaving >= 0) sum -= source[rowOffset + leaving] ?? 0;
      if (entering < width) sum += source[rowOffset + entering] ?? 0;
    }
  }
}

function blurVertical(
  source: Uint8ClampedArray,
  target: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): void {
  const windowSize = radius * 2 + 1;
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -radius; y <= radius; y += 1) {
      if (y >= 0 && y < height) sum += source[y * width + x] ?? 0;
    }
    for (let y = 0; y < height; y += 1) {
      target[y * width + x] = Math.round(sum / windowSize);
      const leaving = y - radius;
      const entering = y + radius + 1;
      if (leaving >= 0) sum -= source[leaving * width + x] ?? 0;
      if (entering < height) sum += source[entering * width + x] ?? 0;
    }
  }
}

export function getSelectionFeatherSupportPadding(radiusPx: number): number {
  const radius = clampRadius(radiusPx);
  if (radius === 0) return 0;
  return Math.ceil(radius / FEATHER_PASS_COUNT) * FEATHER_PASS_COUNT;
}

export function blurAlphaChannelRoi(
  initialInput: Uint8ClampedArray,
  width: number,
  height: number,
  radiusPx: number
): Uint8ClampedArray {
  const radius = clampRadius(radiusPx);
  if (radius === 0) return initialInput;
  const passRadius = Math.max(1, Math.ceil(radius / FEATHER_PASS_COUNT));
  let input: Uint8ClampedArray = initialInput;
  let output: Uint8ClampedArray = new Uint8ClampedArray(input.length);
  for (let pass = 0; pass < FEATHER_PASS_COUNT; pass += 1) {
    blurHorizontal(input, output, width, height, passRadius);
    [input, output] = [output, input];
    blurVertical(input, output, width, height, passRadius);
    [input, output] = [output, input];
  }
  return input;
}

export function featherSelectionMask(
  sourceMask: ImageData,
  sourceBounds: SelectionBounds,
  radiusPx: number
): ImageData {
  const radius = clampRadius(radiusPx);
  if (radius === 0) {
    return new ImageData(
      new Uint8ClampedArray(sourceMask.data),
      sourceMask.width,
      sourceMask.height
    );
  }

  const roi = clampSelectionBoundsToMask(
    sourceBounds,
    sourceMask.width,
    sourceMask.height,
    getSelectionFeatherSupportPadding(radius)
  );
  if (!roi) {
    return new ImageData(sourceMask.width, sourceMask.height);
  }

  const roiInput = new Uint8ClampedArray(roi.width * roi.height);
  for (let y = 0; y < roi.height; y += 1) {
    for (let x = 0; x < roi.width; x += 1) {
      const sourceIndex = ((y + roi.y) * sourceMask.width + x + roi.x) * 4 + 3;
      roiInput[y * roi.width + x] = sourceMask.data[sourceIndex] ?? 0;
    }
  }

  const input = blurAlphaChannelRoi(roiInput, roi.width, roi.height, radius);

  const result = new ImageData(sourceMask.width, sourceMask.height);
  for (let y = 0; y < roi.height; y += 1) {
    for (let x = 0; x < roi.width; x += 1) {
      const alpha = input[y * roi.width + x] ?? 0;
      if (alpha <= 0) continue;
      const targetIndex = ((y + roi.y) * result.width + x + roi.x) * 4;
      result.data[targetIndex] = 255;
      result.data[targetIndex + 1] = 255;
      result.data[targetIndex + 2] = 255;
      result.data[targetIndex + 3] = alpha;
    }
  }
  return result;
}
