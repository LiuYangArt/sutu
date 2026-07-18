import type { SelectionPoint } from '@/stores/selection';
import { forEachBinaryMaskContour, type AlphaMaskBounds } from './selectionAlgorithms';

/**
 * Display-only marching ants LOD contract. Contours in this module are an
 * approximation for rendering ONLY: they must never be consumed by mask
 * reconstruction, fill, brush, move, transform or history logic. The exact
 * selection truth always lives in `selectionMask` (0-255 alpha).
 */
export type MarchingAntsLodId = 'fine' | 'medium' | 'coarse';

export interface MarchingAntsLod {
  id: MarchingAntsLodId;
  /** Integer sampling step (in document pixels) used for the preview raster. */
  step: number;
  /** Ramer-Douglas-Peucker tolerance in document pixels. */
  tolerance: number;
  /** Display contours in document coordinates. */
  contours: SelectionPoint[][];
  contourCount: number;
  pointCount: number;
  /** Contours dropped by the tiny-contour filter and the point budget. */
  droppedContourCount: number;
}

export interface MarchingAntsOutline {
  lods: MarchingAntsLod[];
  /** Number of alpha > 128 pixels in the source threshold bitmap. */
  thresholdPixelCount: number;
  generationMs: number;
}

export interface MarchingAntsLodSpec {
  id: MarchingAntsLodId;
  /** Base sampling step before the preview-raster size cap is applied. */
  baseStep: number;
  /** RDP tolerance in document pixels at step 1; scales with the chosen step. */
  baseTolerance: number;
  pointBudget: number;
}

/**
 * Default LOD tiers. Screen error targets: fine <= 0.75px, medium <= 1px,
 * coarse <= 1.5px at their respective reference zoom ranges. Values are
 * pinned by tests and benchmark artifacts; tune here only with fresh data.
 */
export const MARCHING_ANTS_LOD_SPECS: readonly MarchingAntsLodSpec[] = [
  { id: 'fine', baseStep: 1, baseTolerance: 0.75, pointBudget: 50_000 },
  { id: 'medium', baseStep: 2, baseTolerance: 1, pointBudget: 25_000 },
  { id: 'coarse', baseStep: 4, baseTolerance: 1.5, pointBudget: 10_000 },
];

/** Cap for the sampled preview raster edge so tracing stays bounded. */
const MAX_PREVIEW_RASTER_DIM = 1024;

/** Monotonic zoom edges for LOD selection (display scale in CSS px per doc px). */
const MEDIUM_MIN_SCALE = 0.25;
const FINE_MIN_SCALE = 0.6;
/** Hysteresis margins to avoid flickering between tiers near the edges. */
const HYSTERESIS = 0.2;

function chooseStep(baseStep: number, bounds: AlphaMaskBounds): number {
  const maxDim = Math.max(bounds.width, bounds.height);
  let step = baseStep;
  while (step * 2 <= maxDim / MAX_PREVIEW_RASTER_DIM) {
    step *= 2;
  }
  return step;
}

/**
 * Downsample the threshold bitmap inside `bounds` by max-pooling step x step
 * blocks, preserving the `alpha > 128` semantics: a sampled pixel is selected
 * when any source pixel in its block is selected.
 */
function downsampleThreshold(
  threshold: Uint8Array,
  sourceWidth: number,
  bounds: AlphaMaskBounds,
  step: number,
  sampledWidth: number,
  sampledHeight: number
): Uint8Array {
  const sampled = new Uint8Array(sampledWidth * sampledHeight);
  for (let sy = 0; sy < sampledHeight; sy += 1) {
    const srcY0 = bounds.y + sy * step;
    const srcY1 = Math.min(bounds.y + bounds.height, srcY0 + step);
    for (let sx = 0; sx < sampledWidth; sx += 1) {
      const srcX0 = bounds.x + sx * step;
      const srcX1 = Math.min(bounds.x + bounds.width, srcX0 + step);
      let value = 0;
      for (let y = srcY0; y < srcY1 && value === 0; y += 1) {
        const rowOffset = y * sourceWidth;
        for (let x = srcX0; x < srcX1; x += 1) {
          if (threshold[rowOffset + x] === 1) {
            value = 1;
            break;
          }
        }
      }
      sampled[sy * sampledWidth + sx] = value;
    }
  }
  return sampled;
}

/** Iterative Ramer-Douglas-Peucker on an open polyline (endpoints kept). */
export function simplifyContourRdp(
  points: readonly SelectionPoint[],
  tolerance: number
): SelectionPoint[] {
  const count = points.length;
  if (count <= 2 || tolerance <= 0) return points.slice();

  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const stack: Array<[number, number]> = [[0, count - 1]];

  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    if (last <= first + 1) continue;
    const ax = points[first]!.x;
    const ay = points[first]!.y;
    const bx = points[last]!.x;
    const by = points[last]!.y;
    const dx = bx - ax;
    const dy = by - ay;
    const segmentLengthSq = dx * dx + dy * dy;

    let maxDistanceSq = -1;
    let maxIndex = -1;
    for (let i = first + 1; i < last; i += 1) {
      const point = points[i]!;
      let distanceSq: number;
      if (segmentLengthSq <= 1e-12) {
        const px = point.x - ax;
        const py = point.y - ay;
        distanceSq = px * px + py * py;
      } else {
        const t = ((point.x - ax) * dx + (point.y - ay) * dy) / segmentLengthSq;
        const clamped = Math.max(0, Math.min(1, t));
        const projX = ax + clamped * dx;
        const projY = ay + clamped * dy;
        const px = point.x - projX;
        const py = point.y - projY;
        distanceSq = px * px + py * py;
      }
      if (distanceSq > maxDistanceSq) {
        maxDistanceSq = distanceSq;
        maxIndex = i;
      }
    }

    if (maxIndex > 0 && maxDistanceSq > tolerance * tolerance) {
      keep[maxIndex] = 1;
      stack.push([first, maxIndex], [maxIndex, last]);
    }
  }

  const result: SelectionPoint[] = [];
  for (let i = 0; i < count; i += 1) {
    if (keep[i] === 1) result.push(points[i]!);
  }
  return result;
}

function contourBBox(contour: readonly SelectionPoint[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of contour) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { minX, minY, maxX, maxY };
}

/** Absolute shoelace area; degenerate (<3 points) contours report 0. */
function contourArea(contour: readonly SelectionPoint[]): number {
  const count = contour.length;
  if (count < 3) return 0;
  let area = 0;
  for (let i = 0; i < count; i += 1) {
    const a = contour[i]!;
    const b = contour[(i + 1) % count]!;
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

/** Uniform stride decimation; keeps the first point and closure semantics. */
function decimateContour(contour: readonly SelectionPoint[], maxPoints: number): SelectionPoint[] {
  const count = contour.length;
  if (count <= maxPoints) return contour.slice();
  const target = Math.max(3, maxPoints);
  const stride = count / target;
  const result: SelectionPoint[] = [];
  for (let i = 0; i < target; i += 1) {
    result.push(contour[Math.floor(i * stride)]!);
  }
  return result;
}

function generateLod(
  threshold: Uint8Array,
  width: number,
  bounds: AlphaMaskBounds,
  spec: MarchingAntsLodSpec
): MarchingAntsLod {
  const step = chooseStep(spec.baseStep, bounds);
  const sampledWidth = Math.ceil(bounds.width / step);
  const sampledHeight = Math.ceil(bounds.height / step);
  const sampled = downsampleThreshold(threshold, width, bounds, step, sampledWidth, sampledHeight);

  // Map sampled coordinates back to document space, centering each block.
  const blockCenter = (step - 1) / 2;
  const tolerance = spec.baseTolerance * step;
  let droppedContourCount = 0;

  // Drop contours that are sub-pixel at this LOD, measured on the traced
  // geometry BEFORE simplification (RDP can collapse small closed shapes into
  // degenerate lines and would corrupt the extent measurement). Each contour
  // point stands for a step-sized block, so the visual extent is the point
  // bbox plus one step on each axis. Major outlines are never affected.
  const tinyMaxDimension = 2 * step;
  const tinyMaxArea = tinyMaxDimension * tinyMaxDimension;
  const kept: SelectionPoint[][] = [];
  forEachBinaryMaskContour(sampled, sampledWidth, sampledHeight, {
    bounds: { x: 0, y: 0, width: sampledWidth, height: sampledHeight },
    onContour: (contour) => {
      const mapped = contour.map((point) => ({
        x: bounds.x + point.x * step + blockCenter,
        y: bounds.y + point.y * step + blockCenter,
      }));
      if (mapped.length < 2) {
        droppedContourCount += 1;
        return;
      }
      const bbox = contourBBox(mapped);
      const extentX = bbox.maxX - bbox.minX + step;
      const extentY = bbox.maxY - bbox.minY + step;
      if (Math.max(extentX, extentY) < tinyMaxDimension || extentX * extentY < tinyMaxArea) {
        droppedContourCount += 1;
        return;
      }
      const reduced = simplifyContourRdp(mapped, tolerance);
      if (reduced.length < 2) {
        droppedContourCount += 1;
        return;
      }
      kept.push(reduced);
    },
  });

  // Enforce the point budget: drop smallest-area contours first so primary
  // outlines survive; decimate uniformly as the deterministic last resort.
  let pointCount = kept.reduce((sum, contour) => sum + contour.length, 0);
  let finalContours = kept;
  if (pointCount > spec.pointBudget) {
    const order = kept
      .map((contour, index) => ({ index, area: contourArea(contour) }))
      .sort((a, b) => a.area - b.area || a.index - b.index);
    const dropFlags = new Uint8Array(kept.length);
    let cursor = 0;
    while (pointCount > spec.pointBudget && cursor < order.length - 1) {
      const victim = order[cursor]!;
      dropFlags[victim.index] = 1;
      pointCount -= kept[victim.index]!.length;
      droppedContourCount += 1;
      cursor += 1;
    }
    finalContours = kept.filter((_, index) => dropFlags[index] === 0);
    if (pointCount > spec.pointBudget && finalContours.length > 0) {
      const scale = spec.pointBudget / pointCount;
      finalContours = finalContours.map((contour) =>
        decimateContour(contour, Math.max(3, Math.floor(contour.length * scale)))
      );
      pointCount = finalContours.reduce((sum, contour) => sum + contour.length, 0);
    }
  }

  return {
    id: spec.id,
    step,
    tolerance,
    contours: finalContours,
    contourCount: finalContours.length,
    pointCount,
    droppedContourCount,
  };
}

/**
 * Generate all display LOD tiers from a threshold bitmap (alpha > 128) in one
 * pass set. Deterministic for a given input: same bitmap in, same outline out.
 * `height` is implicit in the bitmap length (width * height). `specs` may be
 * overridden by tests to exercise budget behavior with small fixtures.
 */
export function generateMarchingAntsOutline(
  threshold: Uint8Array,
  width: number,
  bounds: AlphaMaskBounds,
  specs: readonly MarchingAntsLodSpec[] = MARCHING_ANTS_LOD_SPECS
): MarchingAntsOutline {
  const startedAt = performance.now();
  let thresholdPixelCount = 0;
  for (let i = 0; i < threshold.length; i += 1) {
    if (threshold[i] === 1) thresholdPixelCount += 1;
  }
  const lods = specs.map((spec) => generateLod(threshold, width, bounds, spec));
  return {
    lods,
    thresholdPixelCount,
    generationMs: performance.now() - startedAt,
  };
}

export function getMarchingAntsLod(
  outline: MarchingAntsOutline,
  id: MarchingAntsLodId
): MarchingAntsLod | null {
  return outline.lods.find((lod) => lod.id === id) ?? null;
}

/**
 * Pick a display LOD for the current zoom with symmetric hysteresis so the
 * tier never flip-flops near the edges: each tier holds until the scale
 * clearly crosses into a neighbor's range. Pass the currently displayed id
 * (or null on first pick). Panning never affects the pick.
 */
export function selectMarchingAntsLodId(
  scale: number,
  current: MarchingAntsLodId | null
): MarchingAntsLodId {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const fineEnter = FINE_MIN_SCALE * (1 + HYSTERESIS);
  const fineExit = FINE_MIN_SCALE * (1 - HYSTERESIS);
  const mediumEnter = MEDIUM_MIN_SCALE * (1 + HYSTERESIS);
  const mediumExit = MEDIUM_MIN_SCALE * (1 - HYSTERESIS);

  if (current === 'fine') {
    if (safeScale < fineExit) {
      return safeScale < mediumExit ? 'coarse' : 'medium';
    }
    return 'fine';
  }
  if (current === 'medium') {
    if (safeScale >= fineEnter) return 'fine';
    if (safeScale < mediumExit) return 'coarse';
    return 'medium';
  }
  if (current === 'coarse') {
    if (safeScale >= mediumEnter) {
      return safeScale >= fineEnter ? 'fine' : 'medium';
    }
    return 'coarse';
  }
  // First pick: plain edges, then hold via hysteresis afterwards.
  if (safeScale >= FINE_MIN_SCALE) return 'fine';
  if (safeScale < MEDIUM_MIN_SCALE) return 'coarse';
  return 'medium';
}

/** Translate every contour; returns a new outline (input stays immutable). */
export function translateMarchingAntsOutline(
  outline: MarchingAntsOutline,
  dx: number,
  dy: number
): MarchingAntsOutline {
  if (dx === 0 && dy === 0) return outline;
  return {
    ...outline,
    lods: outline.lods.map((lod) => ({
      ...lod,
      contours: lod.contours.map((contour) =>
        contour.map((point) => ({ x: point.x + dx, y: point.y + dy }))
      ),
    })),
  };
}
