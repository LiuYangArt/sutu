import type {
  SplineAnchor,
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
  preferNearLoopEllipse?: boolean;
}

const DEFAULT_RDP_TOLERANCE_PX = 4.2;
const DEFAULT_MAX_ANCHORS = 9;
export const DEFAULT_CLOSE_THRESHOLD_PX = 6;
const DEFAULT_MIN_ANCHOR_SPACING_PX = 28;
const DEFAULT_SMOOTHING_PASSES = 3;
const DUPLICATE_EPSILON_PX = 0.35;
const MIN_TURN_ANGLE_RAD = 0.03;
const TURN_SCORE_ACCEPT_RATIO = 0.33;
const MAX_OPEN_STROKE_TURN_COUNT = 6;
const DIRECTION_SWITCH_RELIABILITY_RATIO = 0.62;
const SPACING_FACTOR_BY_MIN_SPACING = 1.15;
const SPACING_FACTOR_BY_PATH_LENGTH = 0.17;
const HARD_CLUSTER_MIN_PX = 12;
const HARD_CLUSTER_FACTOR = 0.68;
const SAME_DIRECTION_CLUSTER_PATH_RATIO_SWITCHED = 0.28;
const SAME_DIRECTION_CLUSTER_PATH_RATIO_SINGLE = 0.5;
const ENDPOINT_GUARD_FACTOR_BY_MIN_SPACING = 1.05;
const ENDPOINT_GUARD_FACTOR_BY_PATH_LENGTH = 0.08;
const NEAR_LOOP_ENDPOINT_RATIO_MAX = 0.14;
const NEAR_LOOP_TOTAL_TURN_MIN_RAD = Math.PI * 1.35;
const FORCE_CLOSE_NEAR_LOOP_ENDPOINT_RATIO_MAX = 0.08;
const FORCE_CLOSE_NEAR_LOOP_TOTAL_TURN_MIN_RAD = Math.PI * 1.1;
const FORCE_CLOSE_NEAR_LOOP_MIN_PATH_LENGTH_PX = 80;
const ELLIPSE_ARC_KAPPA = (4 / 3) * Math.tan(Math.PI / 8);
const ELLIPSE_MIN_RADIUS_PX = 4;
const DENSE_TURN_CANDIDATE_COUNT_MIN = 7;
const DENSE_TURN_SPACING_FACTOR_BY_MIN_SPACING = 0.88;
const DENSE_TURN_SPACING_FACTOR_BY_PATH_LENGTH = 0.11;
const DENSE_TURN_HARD_CLUSTER_FACTOR = 0.52;
const ALTERNATING_TURN_SCORE_FACTOR = 0.78;
const SIMPLE_ARC_ENDPOINT_RATIO_MIN = 0.24;
const SIMPLE_ARC_OPPOSING_CHORD_SIDE_RATIO_MAX = 0.34;
const SIMPLE_ARC_DEVIATION_FACTOR_BY_MIN_SPACING = 0.52;
const SIMPLE_ARC_DEVIATION_FACTOR_BY_PATH_LENGTH = 0.045;
const SIMPLE_ARC_MIN_DEVIATION_PX = 6;
const SIMPLE_ARC_ENDPOINT_GUARD_FACTOR = 0.9;
const SIMPLE_ARC_TOTAL_TURN_MIN_RAD = 0.32;
const SIMPLE_ARC_TOTAL_TURN_MAX_RAD = Math.PI * 2.4;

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

interface OpenStrokeTurnProfile {
  totalAbsTurnRad: number;
  pathLength: number;
  endpointRatio: number;
}

interface OpenStrokeChordProfile {
  dominantDeviationIndex: number;
  dominantDeviationPx: number;
  opposingSideRatio: number;
  dominantDistanceToClosestEndpointPx: number;
}

interface Vec2 {
  x: number;
  y: number;
}

interface ScalarBounds {
  min: number;
  max: number;
}

interface TurnSpacingPolicy {
  spacingByMinAnchor: number;
  spacingByPathLength: number;
  hardClusterFactor: number;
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

function dot(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

function add(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x + b.x, y: a.y + b.y };
}

function scale(vector: Vec2, scalar: number): Vec2 {
  return { x: vector.x * scalar, y: vector.y * scalar };
}

function isFiniteBounds(bounds: ScalarBounds): boolean {
  return Number.isFinite(bounds.min) && Number.isFinite(bounds.max);
}

function computeProjectedBounds(points: Point2D[], center: Vec2, axis: Vec2): ScalarBounds {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const projection = dot({ x: point.x - center.x, y: point.y - center.y }, axis);
    min = Math.min(min, projection);
    max = Math.max(max, projection);
  }
  return { min, max };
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

function getDirectionalCandidateCounts(
  candidates: ExtremumCandidate[],
  minScore: number
): { positive: number; negative: number } {
  let positive = 0;
  let negative = 0;
  for (const candidate of candidates) {
    if (candidate.score < minScore) {
      continue;
    }
    if (candidate.signedTurn > 0) {
      positive += 1;
      continue;
    }
    if (candidate.signedTurn < 0) {
      negative += 1;
    }
  }
  return { positive, negative };
}

function resolveTurnSpacingPolicy(
  hasAlternatingTurns: boolean,
  candidateCount: number
): TurnSpacingPolicy {
  const useDensePolicy = hasAlternatingTurns && candidateCount >= DENSE_TURN_CANDIDATE_COUNT_MIN;
  if (!useDensePolicy) {
    return {
      spacingByMinAnchor: SPACING_FACTOR_BY_MIN_SPACING,
      spacingByPathLength: SPACING_FACTOR_BY_PATH_LENGTH,
      hardClusterFactor: HARD_CLUSTER_FACTOR,
    };
  }
  return {
    spacingByMinAnchor: DENSE_TURN_SPACING_FACTOR_BY_MIN_SPACING,
    spacingByPathLength: DENSE_TURN_SPACING_FACTOR_BY_PATH_LENGTH,
    hardClusterFactor: DENSE_TURN_HARD_CLUSTER_FACTOR,
  };
}

function isSameTurnDirection(left: ExtremumCandidate, right: ExtremumCandidate): boolean {
  const leftSign = Math.sign(left.signedTurn);
  const rightSign = Math.sign(right.signedTurn);
  return leftSign !== 0 && leftSign === rightSign;
}

function buildOpenStrokeTurnProfile(points: Point2D[]): OpenStrokeTurnProfile {
  const pathLength = computePathLength(points, false);
  const endpointDistance = distance(points[0]!, points[points.length - 1]!);
  const endpointRatio = pathLength > 1e-6 ? endpointDistance / pathLength : 1;

  let totalAbsTurnRad = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    const turn = computeSignedTurn(points[index - 1]!, points[index]!, points[index + 1]!);
    const absTurn = Math.abs(turn);
    totalAbsTurnRad += absTurn;
  }

  return {
    totalAbsTurnRad,
    pathLength,
    endpointRatio,
  };
}

function computeSignedChordDistance(
  point: Point2D,
  lineStart: Point2D,
  lineEnd: Point2D,
  chordLength: number
): number {
  if (chordLength <= 1e-6) {
    return 0;
  }
  const chordDx = lineEnd.x - lineStart.x;
  const chordDy = lineEnd.y - lineStart.y;
  const relX = point.x - lineStart.x;
  const relY = point.y - lineStart.y;
  const cross = chordDx * relY - chordDy * relX;
  return cross / chordLength;
}

function buildOpenStrokeChordProfile(points: Point2D[]): OpenStrokeChordProfile | null {
  if (points.length <= 2) {
    return null;
  }
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const chordLength = distance(start, end);
  if (chordLength <= 1e-6) {
    return null;
  }

  let dominantDeviationIndex = -1;
  let dominantDeviationPx = 0;
  let positiveDeviationEnergy = 0;
  let negativeDeviationEnergy = 0;
  let dominantDistanceToClosestEndpointPx = 0;

  for (let index = 1; index < points.length - 1; index += 1) {
    const point = points[index]!;
    const signedDeviation = computeSignedChordDistance(point, start, end, chordLength);
    const absDeviation = Math.abs(signedDeviation);
    if (absDeviation > dominantDeviationPx) {
      dominantDeviationPx = absDeviation;
      dominantDeviationIndex = index;
      dominantDistanceToClosestEndpointPx = Math.min(distance(start, point), distance(end, point));
    }
    if (signedDeviation > 0) {
      positiveDeviationEnergy += absDeviation;
      continue;
    }
    if (signedDeviation < 0) {
      negativeDeviationEnergy += absDeviation;
    }
  }

  if (dominantDeviationIndex < 1 || dominantDeviationIndex >= points.length - 1) {
    return null;
  }
  const dominantSideEnergy = Math.max(positiveDeviationEnergy, negativeDeviationEnergy);
  const opposingSideEnergy = Math.min(positiveDeviationEnergy, negativeDeviationEnergy);
  const opposingSideRatio = dominantSideEnergy > 1e-6 ? opposingSideEnergy / dominantSideEnergy : 0;

  return {
    dominantDeviationIndex,
    dominantDeviationPx,
    opposingSideRatio,
    dominantDistanceToClosestEndpointPx,
  };
}

function shouldUseSingleBendArcAnchor(
  profile: OpenStrokeTurnProfile,
  chordProfile: OpenStrokeChordProfile,
  minAnchorSpacingPx: number
): boolean {
  const totalAbsTurnRad = profile.totalAbsTurnRad;
  if (profile.endpointRatio <= SIMPLE_ARC_ENDPOINT_RATIO_MIN) {
    return false;
  }
  if (
    totalAbsTurnRad < SIMPLE_ARC_TOTAL_TURN_MIN_RAD ||
    totalAbsTurnRad > SIMPLE_ARC_TOTAL_TURN_MAX_RAD
  ) {
    return false;
  }
  if (chordProfile.opposingSideRatio > SIMPLE_ARC_OPPOSING_CHORD_SIDE_RATIO_MAX) {
    return false;
  }

  const requiredDeviationPx = Math.max(
    SIMPLE_ARC_MIN_DEVIATION_PX,
    minAnchorSpacingPx * SIMPLE_ARC_DEVIATION_FACTOR_BY_MIN_SPACING,
    profile.pathLength * SIMPLE_ARC_DEVIATION_FACTOR_BY_PATH_LENGTH
  );
  if (chordProfile.dominantDeviationPx < requiredDeviationPx) {
    return false;
  }

  return (
    chordProfile.dominantDistanceToClosestEndpointPx >=
    Math.max(SIMPLE_ARC_MIN_DEVIATION_PX, minAnchorSpacingPx * SIMPLE_ARC_ENDPOINT_GUARD_FACTOR)
  );
}

function shouldForceCloseNearLoop(profile: OpenStrokeTurnProfile): boolean {
  return (
    profile.pathLength >= FORCE_CLOSE_NEAR_LOOP_MIN_PATH_LENGTH_PX &&
    profile.endpointRatio <= FORCE_CLOSE_NEAR_LOOP_ENDPOINT_RATIO_MAX &&
    profile.totalAbsTurnRad >= FORCE_CLOSE_NEAR_LOOP_TOTAL_TURN_MIN_RAD
  );
}

function buildClosedEllipseAnchors(points: Point2D[]): SplineAnchor[] {
  const mean = points.reduce((acc, point) => ({ x: acc.x + point.x, y: acc.y + point.y }), {
    x: 0,
    y: 0,
  });
  mean.x /= points.length;
  mean.y /= points.length;

  let covXX = 0;
  let covXY = 0;
  let covYY = 0;
  for (const point of points) {
    const dx = point.x - mean.x;
    const dy = point.y - mean.y;
    covXX += dx * dx;
    covXY += dx * dy;
    covYY += dy * dy;
  }
  covXX /= points.length;
  covXY /= points.length;
  covYY /= points.length;

  const angle = 0.5 * Math.atan2(2 * covXY, covXX - covYY);
  let axisU: Vec2 = { x: Math.cos(angle), y: Math.sin(angle) };
  let axisV: Vec2 = { x: -axisU.y, y: axisU.x };

  let boundsU = computeProjectedBounds(points, mean, axisU);
  let boundsV = computeProjectedBounds(points, mean, axisV);
  if (!isFiniteBounds(boundsU) || !isFiniteBounds(boundsV)) {
    axisU = { x: 1, y: 0 };
    axisV = { x: 0, y: 1 };
    boundsU = computeProjectedBounds(points, mean, axisU);
    boundsV = computeProjectedBounds(points, mean, axisV);
  }

  const radiusU = Math.max(ELLIPSE_MIN_RADIUS_PX, (boundsU.max - boundsU.min) * 0.5);
  const radiusV = Math.max(ELLIPSE_MIN_RADIUS_PX, (boundsV.max - boundsV.min) * 0.5);
  const centerU = (boundsU.max + boundsU.min) * 0.5;
  const centerV = (boundsV.max + boundsV.min) * 0.5;
  const center = add(add(mean, scale(axisU, centerU)), scale(axisV, centerV));

  const p0 = add(center, scale(axisU, radiusU));
  const p1 = add(center, scale(axisV, radiusV));
  const p2 = add(center, scale(axisU, -radiusU));
  const p3 = add(center, scale(axisV, -radiusV));

  const hu = ELLIPSE_ARC_KAPPA * radiusU;
  const hv = ELLIPSE_ARC_KAPPA * radiusV;

  return [
    {
      id: 'anchor-0',
      x: p0.x,
      y: p0.y,
      handleIn: add(p0, scale(axisV, -hv)),
      handleOut: add(p0, scale(axisV, hv)),
      kind: 'smooth',
      role: 'turn',
    },
    {
      id: 'anchor-1',
      x: p1.x,
      y: p1.y,
      handleIn: add(p1, scale(axisU, hu)),
      handleOut: add(p1, scale(axisU, -hu)),
      kind: 'smooth',
      role: 'turn',
    },
    {
      id: 'anchor-2',
      x: p2.x,
      y: p2.y,
      handleIn: add(p2, scale(axisV, hv)),
      handleOut: add(p2, scale(axisV, -hv)),
      kind: 'smooth',
      role: 'turn',
    },
    {
      id: 'anchor-3',
      x: p3.x,
      y: p3.y,
      handleIn: add(p3, scale(axisU, -hu)),
      handleOut: add(p3, scale(axisU, hu)),
      kind: 'smooth',
      role: 'turn',
    },
  ];
}

function selectNearLoopArcIndices(
  points: Point2D[],
  maxAnchors: number,
  minAnchorSpacingPx: number
): number[] {
  const pathLength = computePathLength(points, false);
  const arcInfo = buildArcLengthInfo(points, false);
  const interiorLimit = Math.max(1, Math.min(maxAnchors - 2, 4));
  const interiorCount = Math.min(interiorLimit, pathLength > 900 ? 4 : 3);
  const picked: number[] = [];
  const minSpacing = Math.max(minAnchorSpacingPx * 0.75, pathLength * 0.12);
  const endpointGuardDistance = Math.max(minAnchorSpacingPx * 0.9, pathLength * 0.08);
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const marginByIndex = Math.max(2, Math.floor(points.length * 0.06));
  for (let slot = 1; slot <= interiorCount; slot += 1) {
    const arcTarget = (pathLength * slot) / (interiorCount + 1);
    let bestIndex = -1;
    let bestArcDiff = Number.POSITIVE_INFINITY;
    for (let index = marginByIndex; index <= points.length - 1 - marginByIndex; index += 1) {
      if (index <= 0 || index >= points.length - 1) {
        continue;
      }
      const point = points[index]!;
      const toEndpoint = Math.min(distance(start, point), distance(end, point));
      if (toEndpoint < endpointGuardDistance) {
        continue;
      }
      const conflict = picked.some(
        (existingIndex) => distance(points[existingIndex]!, point) < minSpacing
      );
      if (conflict) {
        continue;
      }
      const arcDiff = Math.abs((arcInfo.cumulative[index] ?? 0) - arcTarget);
      if (arcDiff < bestArcDiff) {
        bestArcDiff = arcDiff;
        bestIndex = index;
      }
    }
    if (bestIndex >= 1 && bestIndex < points.length - 1) {
      picked.push(bestIndex);
    }
  }
  return picked.sort((left, right) => left - right);
}

function selectOpenTurnIndices(
  points: Point2D[],
  maxAnchors: number,
  minAnchorSpacingPx: number
): number[] {
  const safeMinAnchorSpacingPx = Math.max(0, minAnchorSpacingPx);
  const profile = buildOpenStrokeTurnProfile(points);
  const isNearLoopArc =
    profile.endpointRatio <= NEAR_LOOP_ENDPOINT_RATIO_MAX &&
    profile.totalAbsTurnRad >= NEAR_LOOP_TOTAL_TURN_MIN_RAD;

  if (isNearLoopArc) {
    return selectNearLoopArcIndices(points, maxAnchors, safeMinAnchorSpacingPx);
  }

  const chordProfile = buildOpenStrokeChordProfile(points);
  if (chordProfile && shouldUseSingleBendArcAnchor(profile, chordProfile, safeMinAnchorSpacingPx)) {
    return [chordProfile.dominantDeviationIndex];
  }

  return selectTurnIndices(points, maxAnchors, safeMinAnchorSpacingPx);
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
  const alternatingCounts = getDirectionalCandidateCounts(
    candidates,
    strongestScore * ALTERNATING_TURN_SCORE_FACTOR
  );
  const hasAlternatingTurns = alternatingCounts.positive >= 2 && alternatingCounts.negative >= 2;
  const hasReliableDirectionSwitch =
    (weakerDirectionScore >= dominantDirectionScore * DIRECTION_SWITCH_RELIABILITY_RATIO &&
      dominantDirectionScore > 0) ||
    hasAlternatingTurns;
  const dynamicTurnLimit = hasReliableDirectionSwitch ? maxTurnCount : Math.min(maxTurnCount, 2);
  const spacingPolicy = resolveTurnSpacingPolicy(hasAlternatingTurns, candidates.length);
  const spacingThreshold = Math.max(
    minAnchorSpacingPx * spacingPolicy.spacingByMinAnchor,
    pathLength * spacingPolicy.spacingByPathLength
  );
  const hardClusterThreshold = Math.max(
    HARD_CLUSTER_MIN_PX,
    spacingThreshold * spacingPolicy.hardClusterFactor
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
      const candidatePoint = points[candidate.index]!;
      const endpointDistance = Math.min(
        distance(points[0]!, candidatePoint),
        distance(points[points.length - 1]!, candidatePoint)
      );
      const allowNearEndpoint =
        candidate.score >= strongestScore * 0.9 &&
        endpointDistance >= Math.max(minAnchorSpacingPx * 0.8, 10);
      if (!allowNearEndpoint) {
        continue;
      }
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
    preferNearLoopEllipse = true,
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
      canConvertToCircle: false,
      convertedToCircle: false,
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
  const openProfile =
    !resolvedClosed && smoothed.length > 3 ? buildOpenStrokeTurnProfile(smoothed) : null;
  const canConvertToCircle = openProfile ? shouldForceCloseNearLoop(openProfile) : false;
  const convertedToCircle = canConvertToCircle && preferNearLoopEllipse;
  const outputClosed = resolvedClosed || convertedToCircle;

  if (convertedToCircle) {
    const path: SplinePathModel = {
      anchors: buildClosedEllipseAnchors(smoothed),
      closed: true,
    };
    return {
      path,
      autoClosed: autoClosed || convertedToCircle,
      canConvertToCircle,
      convertedToCircle,
      originalPointCount: sanitized.length,
      simplifiedPointCount: simplified.length,
    };
  }

  let fitPoints: Point2D[] = [];
  let roles: SplineAnchorRole[] = [];

  if (resolvedClosed) {
    fitPoints = buildClosedFallbackPoints(smoothed, Math.max(3, safeMaxAnchors));
    roles = new Array<SplineAnchorRole>(fitPoints.length).fill('turn');
  } else if (smoothed.length <= 2) {
    fitPoints = smoothed.slice();
    roles = buildOpenPathRoles(fitPoints.length);
  } else {
    const turnIndices = selectOpenTurnIndices(
      smoothed,
      safeMaxAnchors,
      Math.max(0, minAnchorSpacingPx)
    );
    const selectedIndices = [0, ...turnIndices, smoothed.length - 1];
    fitPoints = selectedIndices.map((index) => smoothed[index]!);
    roles = buildOpenPathRoles(fitPoints.length);
  }

  const anchors = buildSplineAnchorsFromSourcePoints(fitPoints, roles, outputClosed);
  const path: SplinePathModel = {
    anchors,
    closed: outputClosed,
  };

  return {
    path,
    autoClosed: autoClosed || convertedToCircle,
    canConvertToCircle,
    convertedToCircle,
    originalPointCount: sanitized.length,
    simplifiedPointCount: simplified.length,
  };
}
