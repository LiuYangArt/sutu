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
const MIN_TURN_ANGLE_RAD = 0.03;
const TURN_SCORE_ACCEPT_RATIO = 0.33;
const MAX_OPEN_STROKE_TURN_COUNT = 4;
const DIRECTION_SWITCH_RELIABILITY_RATIO = 0.62;
const SPACING_FACTOR_BY_MIN_SPACING = 1.15;
const SPACING_FACTOR_BY_PATH_LENGTH = 0.17;
const HARD_CLUSTER_MIN_PX = 12;
const HARD_CLUSTER_FACTOR = 0.68;
const SAME_DIRECTION_CLUSTER_PATH_RATIO_SWITCHED = 0.28;
const SAME_DIRECTION_CLUSTER_PATH_RATIO_SINGLE = 0.5;
const ENDPOINT_GUARD_FACTOR_BY_MIN_SPACING = 1.05;
const ENDPOINT_GUARD_FACTOR_BY_PATH_LENGTH = 0.08;

type Point2D = SplineSourcePoint;

interface ArcLengthInfo {
  cumulative: number[];
  total: number;
}

interface ExtremumCandidate {
  index: number;
  score: number;
  signedTurn: number;
}

function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function computeSignedTurn(previous: Point2D, point: Point2D, next: Point2D): number {
  const inDx = point.x - previous.x;
  const inDy = point.y - previous.y;
  const outDx = next.x - point.x;
  const outDy = next.y - point.y;
  const inLength = Math.hypot(inDx, inDy);
  const outLength = Math.hypot(outDx, outDy);
  if (inLength <= 1e-6 || outLength <= 1e-6) {
    return 0;
  }
  const cross = inDx * outDy - inDy * outDx;
  const dot = inDx * outDx + inDy * outDy;
  return Math.atan2(cross, dot);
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

function buildTurnCandidates(points: Point2D[], minTurnAngleRad: number): ExtremumCandidate[] {
  if (points.length <= 2) {
    return [];
  }

  const absTurns = new Array<number>(points.length).fill(0);
  const signedTurns = new Array<number>(points.length).fill(0);
  const baseScores = new Array<number>(points.length).fill(0);
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    const next = points[index + 1]!;
    const signedTurn = computeSignedTurn(previous, point, next);
    const absTurn = Math.abs(signedTurn);
    absTurns[index] = absTurn;
    signedTurns[index] = signedTurn;
    const inLength = distance(previous, point);
    const outLength = distance(point, next);
    const bend = perpendicularDistance(point, previous, next);
    baseScores[index] = absTurn * Math.min(inLength, outLength) + bend * 0.42;
  }

  const output: ExtremumCandidate[] = [];
  for (let index = 1; index < points.length - 1; index += 1) {
    const absTurn = absTurns[index]!;
    if (absTurn < minTurnAngleRad) {
      continue;
    }
    output.push({
      index,
      score: baseScores[index]!,
      signedTurn: signedTurns[index]!,
    });
  }

  if (output.length > 0) {
    return output;
  }

  let bestIndex = -1;
  let bestScore = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    if (baseScores[index]! > bestScore) {
      bestScore = baseScores[index]!;
      bestIndex = index;
    }
  }
  if (bestIndex >= 0 && absTurns[bestIndex]! >= minTurnAngleRad * 0.75) {
    return [
      {
        index: bestIndex,
        score: baseScores[bestIndex]!,
        signedTurn: signedTurns[bestIndex]!,
      },
    ];
  }

  return [];
}

function getDirectionalStrongestScores(candidates: ExtremumCandidate[]): {
  positive: number;
  negative: number;
} {
  let positive = 0;
  let negative = 0;
  for (const candidate of candidates) {
    if (candidate.signedTurn > 0) {
      positive = Math.max(positive, candidate.score);
      continue;
    }
    if (candidate.signedTurn < 0) {
      negative = Math.max(negative, candidate.score);
    }
  }
  return { positive, negative };
}

function isSameTurnDirection(left: ExtremumCandidate, right: ExtremumCandidate): boolean {
  const leftSign = Math.sign(left.signedTurn);
  const rightSign = Math.sign(right.signedTurn);
  return leftSign !== 0 && leftSign === rightSign;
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
  const candidates = buildTurnCandidates(points, MIN_TURN_ANGLE_RAD).sort(
    (left, right) => right.score - left.score
  );
  const maxTurnCount = Math.max(0, Math.min(maxAnchors - 2, MAX_OPEN_STROKE_TURN_COUNT));
  const strongestScore = candidates[0]?.score ?? 0;
  const minAcceptedScore = strongestScore * TURN_SCORE_ACCEPT_RATIO;
  const directionalScores = getDirectionalStrongestScores(candidates);
  const dominantDirectionScore = Math.max(directionalScores.positive, directionalScores.negative);
  const weakerDirectionScore = Math.min(directionalScores.positive, directionalScores.negative);
  const hasReliableDirectionSwitch =
    weakerDirectionScore >= dominantDirectionScore * DIRECTION_SWITCH_RELIABILITY_RATIO &&
    dominantDirectionScore > 0;
  const dynamicTurnLimit = hasReliableDirectionSwitch ? maxTurnCount : Math.min(maxTurnCount, 1);
  const spacingThreshold = Math.max(
    minAnchorSpacingPx * SPACING_FACTOR_BY_MIN_SPACING,
    pathLength * SPACING_FACTOR_BY_PATH_LENGTH
  );
  const hardClusterThreshold = Math.max(
    HARD_CLUSTER_MIN_PX,
    spacingThreshold * HARD_CLUSTER_FACTOR
  );
  const endpointGuardDistance = Math.max(
    minAnchorSpacingPx * ENDPOINT_GUARD_FACTOR_BY_MIN_SPACING,
    pathLength * ENDPOINT_GUARD_FACTOR_BY_PATH_LENGTH
  );
  const sameDirectionClusterThreshold = Math.max(
    spacingThreshold,
    pathLength *
      (hasReliableDirectionSwitch
        ? SAME_DIRECTION_CLUSTER_PATH_RATIO_SWITCHED
        : SAME_DIRECTION_CLUSTER_PATH_RATIO_SINGLE)
  );
  const selected: ExtremumCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.score < minAcceptedScore) {
      break;
    }
    if (selected.length >= dynamicTurnLimit) {
      break;
    }
    const arcFromStart = arcInfo.cumulative[candidate.index] ?? 0;
    const arcToEnd = Math.max(0, pathLength - arcFromStart);
    if (arcFromStart < endpointGuardDistance || arcToEnd < endpointGuardDistance) {
      continue;
    }
    const overlapsCluster = selected.some((existingCandidate) => {
      const arcDistance = arcDistanceBetween(
        existingCandidate.index,
        candidate.index,
        arcInfo,
        false
      );
      if (arcDistance < hardClusterThreshold) {
        return true;
      }
      return (
        isSameTurnDirection(existingCandidate, candidate) &&
        arcDistance < sameDirectionClusterThreshold
      );
    });
    if (overlapsCluster) {
      continue;
    }
    selected.push(candidate);
  }

  return selected.map((candidate) => candidate.index).sort((left, right) => left - right);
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
