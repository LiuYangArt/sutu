import {
  getCompactSelectionMaskFromImageData as compactOf,
  scanCompactAlpha,
} from '@/stores/compactSelectionMask';
import { SelectionMode, SelectionPoint } from '@/stores/selection';

/**
 * Alpha threshold for marching-ants display outlines. Only pixels with
 * alpha > 128 produce preview contours; the exact selection mask always
 * keeps the full 0-255 weight range. Never raise this for performance.
 */
export const MARCHING_ANTS_ALPHA_THRESHOLD = 128;

export interface AlphaMaskBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Single-pass analysis of a layer-alpha source. Normalizes RGB in place
 * (white where alpha > 0, cleared elsewhere) while deriving exact alpha > 0
 * bounds and a compact alpha > 128 threshold bitmap for display tracing.
 */
export interface AlphaMaskAnalysis {
  bounds: AlphaMaskBounds | null;
  threshold: Uint8Array;
  selectedPixelCount: number;
  thresholdPixelCount: number;
}

export function analyzeLayerAlphaMask(
  mask: ImageData,
  options?: { normalize?: boolean }
): AlphaMaskAnalysis {
  const normalize = options?.normalize ?? true;
  const width = mask.width;
  const height = mask.height;
  const data = mask.data;
  const threshold = new Uint8Array(width * height);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let selectedPixelCount = 0;
  let thresholdPixelCount = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const index = (rowOffset + x) * 4;
      const alpha = data[index + 3] ?? 0;
      if (alpha > 0) {
        if (normalize) {
          data[index] = 255;
          data[index + 1] = 255;
          data[index + 2] = 255;
        }
        selectedPixelCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      } else if (normalize) {
        data[index] = 0;
        data[index + 1] = 0;
        data[index + 2] = 0;
      }
      if (alpha > MARCHING_ANTS_ALPHA_THRESHOLD) {
        threshold[rowOffset + x] = 1;
        thresholdPixelCount += 1;
      }
    }
  }

  const bounds =
    maxX < minX || maxY < minY
      ? null
      : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  return { bounds, threshold, selectedPixelCount, thresholdPixelCount };
}

/**
 * Whether the alpha > 128 region of the mask exactly fills one axis-aligned
 * rectangle. Used to resolve the free-transform selection profile without
 * relying on display contours.
 */
export function isMaskThresholdFilledRect(mask: ImageData): boolean {
  const compact = compactOf(mask);
  if (compact) {
    const { bounds, count } = scanCompactAlpha(compact, MARCHING_ANTS_ALPHA_THRESHOLD);
    return !!bounds && count === bounds.width * bounds.height;
  }
  const width = mask.width;
  const height = mask.height;
  const data = mask.data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(rowOffset + x) * 4 + 3] ?? 0;
      if (alpha <= MARCHING_ANTS_ALPHA_THRESHOLD) continue;
      count += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (count === 0) return false;
  return count === (maxX - minX + 1) * (maxY - minY + 1);
}

/**
 * Combine two selection masks based on the boolean operation mode.
 */
export function combineMasks(base: ImageData, added: ImageData, mode: SelectionMode): ImageData {
  const width = base.width;
  const height = base.height;
  const result = new ImageData(width, height);

  for (let i = 0; i < base.data.length; i += 4) {
    const baseAlpha = base.data[i + 3];
    const addedAlpha = added.data[i + 3];

    // Safety check for undefined (though iterating by length should be safe)
    if (baseAlpha === undefined || addedAlpha === undefined) continue;

    let finalAlpha = 0;

    switch (mode) {
      case 'new':
        finalAlpha = addedAlpha;
        break;
      case 'add':
        // Soft union: accumulate overlapping coverage and clamp to a valid mask alpha.
        finalAlpha = Math.min(255, baseAlpha + addedAlpha);
        break;
      case 'subtract':
        // Subtract: Base - Added (clamped)
        finalAlpha = Math.max(0, baseAlpha - addedAlpha);
        break;
      case 'intersect':
        // Intersect: Min alpha
        finalAlpha = Math.min(baseAlpha, addedAlpha);
        break;
    }

    // Set white color with calculated alpha
    if (finalAlpha > 0) {
      result.data[i] = 255; // R
      result.data[i + 1] = 255; // G
      result.data[i + 2] = 255; // B
      result.data[i + 3] = finalAlpha; // A
    } else {
      // Clear pixel (default is 0,0,0,0 but explicit is clearer)
      result.data[i] = 0;
      result.data[i + 1] = 0;
      result.data[i + 2] = 0;
      result.data[i + 3] = 0;
    }
  }

  return result;
}

/**
 * Normalize raw layer pixels into a selection mask in place: RGB is forced to
 * white where alpha is non-zero and fully cleared elsewhere, while the alpha
 * channel keeps the original per-pixel selection weight. The buffer is owned
 * by the caller and mutated to avoid a second full-canvas allocation.
 */
export function normalizeLayerAlphaMask(mask: ImageData): ImageData {
  const data = mask.data;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0;
    if (alpha > 0) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
    } else {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
    }
  }
  return mask;
}

/**
 * Trace the contours of a binary mask to generate vector paths.
 * Uses Moore-Neighbor Tracing algorithm to find all boundaries.
 * Returns an array of paths (polygons), where each path is an array of SelectionPoints.
 */
export function traceMaskToPaths(mask: ImageData): SelectionPoint[][] {
  const width = mask.width;
  const height = mask.height;
  const data = mask.data;
  const threshold = new Uint8Array(width * height);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if ((data[pixel * 4 + 3] ?? 0) > MARCHING_ANTS_ALPHA_THRESHOLD) {
      threshold[pixel] = 1;
    }
  }
  return traceBinaryMaskToPaths(threshold, width, height);
}

export interface TraceBinaryMaskOptions {
  /** Restrict contour discovery to this region (pixels outside read as empty). */
  bounds?: AlphaMaskBounds | null;
  /** Hard step cap for a single contour walk. Defaults to 4x pixel count. */
  maxContourSteps?: number;
  /** Hard step cap shared by all contour walks. Defaults to 8x pixel count. */
  maxTotalSteps?: number;
}

/**
 * Trace contours of a 1-byte-per-pixel binary mask, invoking `onContour` for
 * each traced contour. Streaming form of {@link traceBinaryMaskToPaths} so
 * callers can simplify/discard raw contours one at a time instead of holding
 * every raw point of a complex mask in memory at once. Bounded by explicit
 * iteration budgets so pathological inputs fail fast with a diagnosable
 * error instead of occupying a worker for an unbounded time.
 */
export function forEachBinaryMaskContour(
  selected: Uint8Array,
  width: number,
  height: number,
  options: TraceBinaryMaskOptions & { onContour: (contour: SelectionPoint[]) => void }
): void {
  if (selected.length < width * height) {
    throw new Error(
      `Binary mask buffer too small for tracing: ${selected.length} < ${width * height}`
    );
  }
  const bounds = options?.bounds ?? null;
  const scanMinX = Math.max(0, bounds?.x ?? 0);
  const scanMinY = Math.max(0, bounds?.y ?? 0);
  const scanMaxX = Math.min(width, bounds ? bounds.x + bounds.width : width);
  const scanMaxY = Math.min(height, bounds ? bounds.y + bounds.height : height);
  if (scanMaxX <= scanMinX || scanMaxY <= scanMinY) return;

  const pixelCount = width * height;
  const maxContourSteps = options?.maxContourSteps ?? pixelCount * 4;
  const maxTotalSteps = options?.maxTotalSteps ?? pixelCount * 8;
  let totalSteps = 0;

  // Track visited pixels to avoid re-tracing the same contour.
  const visitedStart = new Uint8Array(width * height);

  const isSelected = (x: number, y: number): boolean => {
    if (x < 0 || x >= width || y < 0 || y >= height) return false;
    return selected[y * width + x] === 1;
  };

  for (let y = scanMinY; y < scanMaxY; y += 1) {
    for (let x = scanMinX; x < scanMaxX; x += 1) {
      const idx = y * width + x;
      if (!isSelected(x, y) || visitedStart[idx]) continue;

      // Only boundary pixels (at least one empty 4-neighbor) start a contour.
      const isBoundary =
        !isSelected(x - 1, y) ||
        !isSelected(x + 1, y) ||
        !isSelected(x, y - 1) ||
        !isSelected(x, y + 1);
      if (!isBoundary) continue;

      // Determine entry direction for Moore-Neighbor tracing.
      let backtrack: { x: number; y: number } | null = null;
      if (!isSelected(x - 1, y)) backtrack = { x: x - 1, y };
      else if (!isSelected(x, y - 1)) backtrack = { x, y: y - 1 };
      else if (!isSelected(x + 1, y)) backtrack = { x: x + 1, y };
      else if (!isSelected(x, y + 1)) backtrack = { x, y: y + 1 };
      if (!backtrack) continue;

      const path = mooreNeighborTrace(
        selected,
        width,
        height,
        x,
        y,
        backtrack,
        visitedStart,
        maxContourSteps,
        maxTotalSteps - totalSteps
      );
      totalSteps += path.steps;
      if (path.points.length > 2) {
        options.onContour(path.points);
      }
    }
  }
}

/**
 * Trace contours of a 1-byte-per-pixel binary mask into an array. Bounded by
 * explicit iteration budgets; for very complex masks prefer
 * {@link forEachBinaryMaskContour} to avoid holding all raw points at once.
 */
export function traceBinaryMaskToPaths(
  selected: Uint8Array,
  width: number,
  height: number,
  options?: TraceBinaryMaskOptions
): SelectionPoint[][] {
  const paths: SelectionPoint[][] = [];
  forEachBinaryMaskContour(selected, width, height, {
    ...options,
    onContour: (contour) => {
      paths.push(contour);
    },
  });
  return paths;
}

function mooreNeighborTrace(
  selected: Uint8Array,
  width: number,
  height: number,
  startX: number,
  startY: number,
  startBacktrack: { x: number; y: number },
  visitedMap: Uint8Array,
  maxContourSteps: number,
  remainingTotalSteps: number
): { points: SelectionPoint[]; steps: number } {
  const path: SelectionPoint[] = [];

  const isSelected = (x: number, y: number): boolean => {
    if (x < 0 || x >= width || y < 0 || y >= height) return false;
    return selected[y * width + x] === 1;
  };

  let cx = startX;
  let cy = startY;
  let bx = startBacktrack.x;
  let by = startBacktrack.y;

  // Moore-Neighbor tracing
  // B = backtrack (previous empty pixel)
  // C = current pixel (boundary pixel)
  path.push({ x: cx, y: cy });
  visitedMap[cy * width + cx] = 1;

  let step = 0;
  let completed = false;
  const stepCap = Math.min(maxContourSteps, remainingTotalSteps);

  while (step < stepCap) {
    const neighbors = [
      { x: cx, y: cy - 1 }, // N
      { x: cx + 1, y: cy - 1 }, // NE
      { x: cx + 1, y: cy }, // E
      { x: cx + 1, y: cy + 1 }, // SE
      { x: cx, y: cy + 1 }, // S
      { x: cx - 1, y: cy + 1 }, // SW
      { x: cx - 1, y: cy }, // W
      { x: cx - 1, y: cy - 1 }, // NW
    ];

    let bIdx = -1;
    for (let k = 0; k < 8; k++) {
      const n = neighbors[k];
      if (n && n.x === bx && n.y === by) {
        bIdx = k;
        break;
      }
    }

    if (bIdx === -1) {
      // Should not happen in standard Moore tracing; keep the partial path.
      completed = true;
      break;
    }

    let nextPixel = null;
    let nextBacktrack = null;

    // Scan clockwise from B.
    for (let j = 0; j < 8; j++) {
      const idx = (bIdx + 1 + j) % 8;
      const n = neighbors[idx];
      if (n && isSelected(n.x, n.y)) {
        nextPixel = n;
        const prevIdx = (idx + 7) % 8;
        nextBacktrack = neighbors[prevIdx];
        break;
      }
    }

    if (!nextPixel) {
      // Isolated pixel.
      completed = true;
      break;
    }

    if (nextPixel.x === startX && nextPixel.y === startY) {
      // Closed loop.
      completed = true;
      break;
    }

    path.push(nextPixel);
    visitedMap[nextPixel.y * width + nextPixel.x] = 1;

    cx = nextPixel.x;
    cy = nextPixel.y;
    bx = nextBacktrack!.x;
    by = nextBacktrack!.y;

    step += 1;
  }

  if (!completed) {
    throw new Error(
      `Marching ants trace exceeded iteration budget (size=${width}x${height}, start=${startX},${startY}, contourSteps=${step}, cap=${stepCap})`
    );
  }

  return { points: path, steps: step };
}
