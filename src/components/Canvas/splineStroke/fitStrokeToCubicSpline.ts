import type {
  SplineAnchorRole,
  SplineFitResult,
  SplinePathModel,
  StrokeCapturePoint,
} from './types';
import {
  buildSplineAnchorsFromSourcePoints,
  type SplineSourcePoint,
} from './fitStrokeToCubicSplineAnchors';

interface FitStrokeToCubicSplineOptions {
  rdpTolerancePx?: number;
  maxAnchors?: number;
  closeThresholdPx?: number;
  minAnchorSpacingPx?: number;
  smoothingPasses?: number;
  closed?: boolean;
}

const DEFAULT_RDP_TOLERANCE_PX = 4.2;
const DEFAULT_MAX_ANCHORS = 9;
export const DEFAULT_CLOSE_THRESHOLD_PX = 6;
const DEFAULT_MIN_ANCHOR_SPACING_PX = 28;
const DEFAULT_SMOOTHING_PASSES = 3;
const DUPLICATE_EPSILON_PX = 0.35;

type Point2D = SplineSourcePoint;

interface ArcLengthInfo {
  cumulative: number[];
  total: number;
}

interface ExtremumCandidate {
  index: number;
  score: number;
}

function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function dot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

function normalizeVector(x: number, y: number): Point2D | null {
  const length = Math.hypot(x, y);
  if (length <= 1e-6) {
    return null;
  }
  return {
    x: x / length,
    y: y / length,
  };
}

function perpendicularDistance(point: Point2D, lineStart: Point2D, lineEnd: Point2D): number {
  const lineDx = lineEnd.x - lineStart.x;
  const lineDy = lineEnd.y - lineStart.y;
  const lineLengthSquared = lineDx * lineDx + lineDy * lineDy;
  if (lineLengthSquared <= 1e-8) {
    return distance(point, lineStart);
  }
  const t =
    ((point.x - lineStart.x) * lineDx + (point.y - lineStart.y) * lineDy) /
    Math.max(lineLengthSquared, 1e-8);
  const clampedT = clamp(t, 0, 1);
  const projection = {
    x: lineStart.x + lineDx * clampedT,
    y: lineStart.y + lineDy * clampedT,
  };
  return distance(point, projection);
}

function simplifyRdp(points: Point2D[], tolerance: number): Point2D[] {
  if (points.length <= 2) {
    return points.slice();
  }

  const endIndex = points.length - 1;
  let maxDistance = 0;
  let splitIndex = 0;

  for (let index = 1; index < endIndex; index += 1) {
    const value = perpendicularDistance(points[index]!, points[0]!, points[endIndex]!);
    if (value > maxDistance) {
      maxDistance = value;
      splitIndex = index;
    }
  }

  if (maxDistance <= tolerance || splitIndex <= 0) {
    return [points[0]!, points[endIndex]!];
  }

  const left = simplifyRdp(points.slice(0, splitIndex + 1), tolerance);
  const right = simplifyRdp(points.slice(splitIndex), tolerance);
  return [...left.slice(0, -1), ...right];
}

function sanitizePoints(points: StrokeCapturePoint[]): Point2D[] {
  return points
    .map((point) => ({ x: point.x, y: point.y }))
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
}

function deduplicatePoints(points: Point2D[]): Point2D[] {
  if (points.length <= 1) return points.slice();
  const result: Point2D[] = [points[0]!];
  for (let index = 1; index < points.length; index += 1) {
    const current = points[index]!;
    const previous = result[result.length - 1]!;
    if (distance(current, previous) <= DUPLICATE_EPSILON_PX) {
      continue;
    }
    result.push(current);
  }
  return result;
}

function computePathLength(points: Point2D[], closed: boolean): number {
  if (points.length <= 1) return 0;
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distance(points[index - 1]!, points[index]!);
  }
  if (closed) {
    total += distance(points[points.length - 1]!, points[0]!);
  }
  return total;
}

function buildArcLengthInfo(points: Point2D[], closed: boolean): ArcLengthInfo {
  const cumulative = new Array<number>(points.length).fill(0);
  if (points.length <= 1) {
    return { cumulative, total: 0 };
  }

  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distance(points[index - 1]!, points[index]!);
    cumulative[index] = total;
  }
  if (closed) {
    total += distance(points[points.length - 1]!, points[0]!);
  }
  return {
    cumulative,
    total,
  };
}

function arcDistanceBetween(a: number, b: number, arcInfo: ArcLengthInfo, closed: boolean): number {
  const raw = Math.abs(arcInfo.cumulative[a]! - arcInfo.cumulative[b]!);
  if (!closed) {
    return raw;
  }
  return Math.min(raw, Math.max(0, arcInfo.total - raw));
}

function smoothPoints(points: Point2D[], closed: boolean, passes: number): Point2D[] {
  if (passes <= 0 || points.length <= 2) return points.slice();
  let current = points.slice();
  for (let pass = 0; pass < passes; pass += 1) {
    current = current.map((point, index) => {
      if (!closed && (index === 0 || index === current.length - 1)) {
        return { ...point };
      }
      const previous = closed
        ? current[(index - 1 + current.length) % current.length]!
        : current[Math.max(0, index - 1)]!;
      const next = closed
        ? current[(index + 1) % current.length]!
        : current[Math.min(current.length - 1, index + 1)]!;
      return {
        x: previous.x * 0.25 + point.x * 0.5 + next.x * 0.25,
        y: previous.y * 0.25 + point.y * 0.5 + next.y * 0.25,
      };
    });
  }
  return current;
}

function resolveOpenStrokeAxis(points: Point2D[]): Point2D {
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const direct = normalizeVector(end.x - start.x, end.y - start.y);
  if (direct) {
    return direct;
  }

  for (let index = points.length - 1; index > 0; index -= 1) {
    const candidate = normalizeVector(points[index]!.x - start.x, points[index]!.y - start.y);
    if (candidate) {
      return candidate;
    }
  }

  return { x: 1, y: 0 };
}

function buildNormalValues(points: Point2D[]): number[] {
  const origin = points[0]!;
  const axis = resolveOpenStrokeAxis(points);
  const normal = { x: -axis.y, y: axis.x };
  return points.map((point) => dot({ x: point.x - origin.x, y: point.y - origin.y }, normal));
}

function resolveSlopeSign(value: number, epsilon: number): number {
  if (value > epsilon) return 1;
  if (value < -epsilon) return -1;
  return 0;
}

function buildExtremaCandidates(values: number[], minProminencePx: number): ExtremumCandidate[] {
  if (values.length <= 2) {
    return [];
  }

  const maxAbsValue = values.reduce((best, value) => Math.max(best, Math.abs(value)), 0);
  if (maxAbsValue < minProminencePx) {
    return [];
  }

  const slopeEpsilon = Math.max(0.4, maxAbsValue * 0.015);
  const prominenceThreshold = Math.max(minProminencePx, maxAbsValue * 0.22);
  const candidates: ExtremumCandidate[] = [];
  const deltas = values.slice(1).map((value, index) => value - values[index]!);

  const findPreviousTrend = (pivot: number): number => {
    for (let index = pivot - 1; index >= 0; index -= 1) {
      const sign = resolveSlopeSign(deltas[index]!, slopeEpsilon);
      if (sign !== 0) {
        return sign;
      }
    }
    return 0;
  };

  const findNextTrend = (pivot: number): number => {
    for (let index = pivot; index < deltas.length; index += 1) {
      const sign = resolveSlopeSign(deltas[index]!, slopeEpsilon);
      if (sign !== 0) {
        return sign;
      }
    }
    return 0;
  };

  for (let index = 1; index < values.length - 1; index += 1) {
    const before = findPreviousTrend(index);
    const after = findNextTrend(index);
    if (before === 0 || after === 0 || before === after) {
      continue;
    }
    const score = Math.abs(values[index]!);
    if (score < prominenceThreshold) {
      continue;
    }
    candidates.push({
      index,
      score,
    });
  }

  if (candidates.length > 0) {
    const merged: ExtremumCandidate[] = [];
    let currentCluster: ExtremumCandidate[] = [candidates[0]!];

    for (let index = 1; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const previous = currentCluster[currentCluster.length - 1]!;
      const previousSign = Math.sign(values[previous.index]!);
      const nextSign = Math.sign(values[candidate.index]!);
      if (previousSign !== 0 && previousSign === nextSign) {
        currentCluster.push(candidate);
        continue;
      }
      currentCluster.sort((left, right) => right.score - left.score);
      merged.push(currentCluster[0]!);
      currentCluster = [candidate];
    }

    currentCluster.sort((left, right) => right.score - left.score);
    merged.push(currentCluster[0]!);
    return merged;
  }

  let bestIndex = -1;
  let bestScore = 0;
  for (let index = 1; index < values.length - 1; index += 1) {
    const score = Math.abs(values[index]!);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }
  if (bestIndex >= 0 && bestScore >= prominenceThreshold) {
    return [
      {
        index: bestIndex,
        score: bestScore,
      },
    ];
  }

  return [];
}

function selectTurnIndices(
  points: Point2D[],
  maxAnchors: number,
  minAnchorSpacingPx: number
): number[] {
  if (points.length <= 2) {
    return [];
  }

  const pathLength = computePathLength(points, false);
  const arcInfo = buildArcLengthInfo(points, false);
  const values = buildNormalValues(points);
  const minProminencePx = Math.max(8, minAnchorSpacingPx * 0.35, pathLength * 0.015);
  const candidates = buildExtremaCandidates(values, minProminencePx).sort(
    (left, right) => right.score - left.score
  );
  const maxTurnCount = Math.max(0, maxAnchors - 2);
  const spacingThreshold = Math.max(minAnchorSpacingPx, pathLength * 0.12);
  const selected: number[] = [];

  for (const candidate of candidates) {
    if (selected.length >= maxTurnCount) {
      break;
    }
    if (
      selected.some(
        (existingIndex) =>
          arcDistanceBetween(existingIndex, candidate.index, arcInfo, false) < spacingThreshold
      )
    ) {
      continue;
    }
    selected.push(candidate.index);
  }

  return selected.sort((left, right) => left - right);
}

function buildOpenPathRoles(anchorCount: number): SplineAnchorRole[] {
  if (anchorCount <= 0) return [];
  if (anchorCount === 1) return ['endpoint'];
  return new Array<SplineAnchorRole>(anchorCount)
    .fill('turn')
    .map((role, index) => (index === 0 || index === anchorCount - 1 ? 'endpoint' : role));
}

function buildClosedFallbackPoints(points: Point2D[], maxAnchors: number): Point2D[] {
  const minimum = 3;
  if (points.length <= minimum) {
    return points.slice();
  }
  const targetCount = clamp(Math.min(maxAnchors, points.length), minimum, points.length);
  const output: Point2D[] = [];
  for (let index = 0; index < targetCount; index += 1) {
    const t = index / targetCount;
    output.push(points[Math.floor(t * points.length) % points.length]!);
  }
  return output;
}

export function fitStrokeToCubicSpline(
  points: StrokeCapturePoint[],
  {
    rdpTolerancePx = DEFAULT_RDP_TOLERANCE_PX,
    maxAnchors = DEFAULT_MAX_ANCHORS,
    closeThresholdPx = DEFAULT_CLOSE_THRESHOLD_PX,
    minAnchorSpacingPx = DEFAULT_MIN_ANCHOR_SPACING_PX,
    smoothingPasses = DEFAULT_SMOOTHING_PASSES,
    closed,
  }: FitStrokeToCubicSplineOptions = {}
): SplineFitResult {
  const sanitized = deduplicatePoints(sanitizePoints(points));
  if (sanitized.length === 0) {
    return {
      path: {
        anchors: [],
        closed: false,
      },
      autoClosed: false,
      originalPointCount: 0,
      simplifiedPointCount: 0,
    };
  }

  const autoClosed =
    sanitized.length >= 3 &&
    distance(sanitized[0]!, sanitized[sanitized.length - 1]!) <= closeThresholdPx;
  const resolvedClosed = typeof closed === 'boolean' ? closed : autoClosed;

  let basePoints = sanitized;
  if (resolvedClosed && basePoints.length >= 2) {
    const first = basePoints[0]!;
    const last = basePoints[basePoints.length - 1]!;
    if (distance(first, last) <= closeThresholdPx) {
      basePoints = basePoints.slice(0, -1);
    }
  }

  const smoothed = smoothPoints(basePoints, resolvedClosed, Math.max(0, smoothingPasses));
  const simplified = simplifyRdp(smoothed, Math.max(0, rdpTolerancePx));
  const safeMaxAnchors = Math.max(2, maxAnchors);

  let fitPoints: Point2D[] = [];
  let roles: SplineAnchorRole[] = [];

  if (resolvedClosed) {
    fitPoints = buildClosedFallbackPoints(smoothed, Math.max(3, safeMaxAnchors));
    roles = new Array<SplineAnchorRole>(fitPoints.length).fill('turn');
  } else if (smoothed.length <= 2) {
    fitPoints = smoothed.slice();
    roles = buildOpenPathRoles(fitPoints.length);
  } else {
    const turnIndices = selectTurnIndices(
      smoothed,
      safeMaxAnchors,
      Math.max(0, minAnchorSpacingPx)
    );
    const selectedIndices = [0, ...turnIndices, smoothed.length - 1];
    fitPoints = selectedIndices.map((index) => smoothed[index]!);
    roles = buildOpenPathRoles(fitPoints.length);
  }

  const anchors = buildSplineAnchorsFromSourcePoints(fitPoints, roles, resolvedClosed);
  const path: SplinePathModel = {
    anchors,
    closed: resolvedClosed,
  };

  return {
    path,
    autoClosed,
    originalPointCount: sanitized.length,
    simplifiedPointCount: simplified.length,
  };
}
