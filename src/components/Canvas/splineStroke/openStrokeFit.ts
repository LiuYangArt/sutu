import { buildSplineAnchorsFromSourcePoints } from './fitStrokeToCubicSplineAnchors';
import {
  buildOpenStrokeArcLengthInfo,
  distanceBetweenOpenStrokePoints,
  type OpenStrokeArcLengthInfo,
  type OpenStrokePoint,
} from './openStrokeResample';
import { seedDominantWaveTurnGroupAnchors } from './openStrokeWaveSeed';
import type { SplineAnchor, SplineAnchorRole } from './types';

interface SegmentPointError {
  pointIndex: number;
  distancePx: number;
}

interface SplineSegmentError {
  segmentIndex: number;
  startSourceIndex: number;
  endSourceIndex: number;
  maxDistancePx: number;
  meanDistancePx: number;
  worstPointIndex: number;
  pointErrors: SegmentPointError[];
}

interface TurnCandidate {
  index: number;
  score: number;
  signedTurn: number;
}

export interface OpenStrokeFitMetrics {
  maxFitErrorPx: number;
  meanFitErrorPx: number;
  worstSegmentIndex: number;
  worstPointIndex: number;
  segmentErrors: SplineSegmentError[];
}

export interface OpenStrokeFitResult {
  anchorIndices: number[];
  fitPoints: OpenStrokePoint[];
  roles: SplineAnchorRole[];
  metrics: OpenStrokeFitMetrics;
  softBudgetExceeded: boolean;
}

interface OpenFitThresholds {
  maxErrorPx: number;
  meanErrorPx: number;
}

const SEGMENT_SAMPLE_COUNT = 24;
const MAX_SOFT_BUDGET_OVERFLOW = 2;
const SIMPLE_ARC_ENDPOINT_RATIO_MIN = 0.24;
const SIMPLE_ARC_OPPOSING_CHORD_SIDE_RATIO_MAX = 0.18;
const SIMPLE_ARC_MIN_DEVIATION_PX = 6;
const SIMPLE_ARC_TOTAL_TURN_MIN_RAD = 0.28;
const SIMPLE_ARC_TOTAL_TURN_MAX_RAD = Math.PI * 2.35;
const TURN_CANDIDATE_MIN_ANGLE_RAD = 0.08;
const TURN_CANDIDATE_SELECTION_RATIO = 0.72;
const SIMPLE_WAVE_SIDE_RATIO_MIN = 0.32;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function perpendicularDistanceToChord(
  point: OpenStrokePoint,
  start: OpenStrokePoint,
  end: OpenStrokePoint
): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared <= 1e-8) {
    return distanceBetweenOpenStrokePoints(point, start);
  }
  const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared, 0, 1);
  const projection = {
    x: start.x + dx * t,
    y: start.y + dy * t,
  };
  return distanceBetweenOpenStrokePoints(point, projection);
}

function computeSignedChordDistance(
  point: OpenStrokePoint,
  start: OpenStrokePoint,
  end: OpenStrokePoint
): number {
  const chordDx = end.x - start.x;
  const chordDy = end.y - start.y;
  const chordLength = Math.hypot(chordDx, chordDy);
  if (chordLength <= 1e-6) {
    return 0;
  }
  const relX = point.x - start.x;
  const relY = point.y - start.y;
  return (chordDx * relY - chordDy * relX) / chordLength;
}

function computeSignedTurn(
  previous: OpenStrokePoint,
  point: OpenStrokePoint,
  next: OpenStrokePoint
): number {
  const inDx = point.x - previous.x;
  const inDy = point.y - previous.y;
  const outDx = next.x - point.x;
  const outDy = next.y - point.y;
  const inLength = Math.hypot(inDx, inDy);
  const outLength = Math.hypot(outDx, outDy);
  if (inLength <= 1e-6 || outLength <= 1e-6) {
    return 0;
  }
  return Math.atan2(inDx * outDy - inDy * outDx, inDx * outDx + inDy * outDy);
}

function buildTurnCandidates(points: readonly OpenStrokePoint[]): TurnCandidate[] {
  if (points.length <= 2) {
    return [];
  }

  const candidates: TurnCandidate[] = [];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    const next = points[index + 1]!;
    const signedTurn = computeSignedTurn(previous, point, next);
    const absTurn = Math.abs(signedTurn);
    if (absTurn < TURN_CANDIDATE_MIN_ANGLE_RAD) {
      continue;
    }
    const previousDistance = distanceBetweenOpenStrokePoints(previous, point);
    const nextDistance = distanceBetweenOpenStrokePoints(point, next);
    const bendDistance = perpendicularDistanceToChord(point, previous, next);
    candidates.push({
      index,
      signedTurn,
      score: absTurn * Math.min(previousDistance, nextDistance) + bendDistance * 0.45,
    });
  }

  return candidates.sort((left, right) => right.score - left.score);
}

function seedDominantWaveAnchors(
  points: readonly OpenStrokePoint[],
  minAnchorSpacingPx: number,
  arcInfo: OpenStrokeArcLengthInfo,
  maxInteriorAnchors: number
): number[] | null {
  const waveAnchorIndices = seedDominantWaveTurnGroupAnchors(
    points,
    arcInfo,
    minAnchorSpacingPx,
    maxInteriorAnchors,
    (anchorIndices, roles) => measureSplineFitError(points, anchorIndices, roles)
  );
  if (waveAnchorIndices) {
    return waveAnchorIndices;
  }

  const start = points[0]!;
  const end = points[points.length - 1]!;
  let positiveIndex = -1;
  let positiveDeviation = 0;
  let negativeIndex = -1;
  let negativeDeviation = 0;

  for (let index = 1; index < points.length - 1; index += 1) {
    const signedDeviation = computeSignedChordDistance(points[index]!, start, end);
    if (signedDeviation > positiveDeviation) {
      positiveDeviation = signedDeviation;
      positiveIndex = index;
    }
    if (-signedDeviation > negativeDeviation) {
      negativeDeviation = -signedDeviation;
      negativeIndex = index;
    }
  }

  if (positiveIndex < 0 || negativeIndex < 0) {
    return null;
  }

  const dominantDeviation = Math.max(positiveDeviation, negativeDeviation);
  const secondaryDeviation = Math.min(positiveDeviation, negativeDeviation);
  if (
    dominantDeviation < Math.max(SIMPLE_ARC_MIN_DEVIATION_PX, minAnchorSpacingPx * 0.55) ||
    secondaryDeviation <
      Math.max(SIMPLE_ARC_MIN_DEVIATION_PX, dominantDeviation * SIMPLE_WAVE_SIDE_RATIO_MIN)
  ) {
    return null;
  }

  const leftIndex = Math.min(positiveIndex, negativeIndex);
  const rightIndex = Math.max(positiveIndex, negativeIndex);
  const leftArcDistance = arcInfo.cumulative[leftIndex] ?? 0;
  const rightArcDistance = arcInfo.cumulative[rightIndex] ?? 0;
  const midArcDistance = rightArcDistance - leftArcDistance;
  const startGap = leftArcDistance;
  const endGap = (arcInfo.total ?? 0) - rightArcDistance;
  if (
    startGap < Math.max(8, minAnchorSpacingPx * 0.8) ||
    endGap < Math.max(8, minAnchorSpacingPx * 0.8) ||
    midArcDistance < Math.max(8, minAnchorSpacingPx * 1.1)
  ) {
    return null;
  }

  return ensureUniqueSortedAnchorIndices([0, leftIndex, rightIndex, points.length - 1]);
}

function shouldKeepMinimalThreeAnchorModel(
  points: readonly OpenStrokePoint[],
  dominantDeviationIndex: number,
  minAnchorSpacingPx: number
): boolean {
  if (points.length <= 2) {
    return true;
  }

  const start = points[0]!;
  const end = points[points.length - 1]!;
  const pathLength = buildOpenStrokeArcLengthInfo(points).total;
  const endpointDistance = distanceBetweenOpenStrokePoints(start, end);
  const endpointRatio = pathLength > 1e-6 ? endpointDistance / pathLength : 1;
  if (endpointRatio <= SIMPLE_ARC_ENDPOINT_RATIO_MIN) {
    return false;
  }

  let totalAbsTurn = 0;
  let positiveDeviationEnergy = 0;
  let negativeDeviationEnergy = 0;
  let dominantDeviationPx = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    totalAbsTurn += Math.abs(
      computeSignedTurn(points[index - 1]!, points[index]!, points[index + 1]!)
    );
    const signedDeviation = computeSignedChordDistance(points[index]!, start, end);
    const absDeviation = Math.abs(signedDeviation);
    dominantDeviationPx = Math.max(dominantDeviationPx, absDeviation);
    if (signedDeviation > 0) {
      positiveDeviationEnergy += absDeviation;
    } else if (signedDeviation < 0) {
      negativeDeviationEnergy += absDeviation;
    }
  }
  if (
    totalAbsTurn < SIMPLE_ARC_TOTAL_TURN_MIN_RAD ||
    totalAbsTurn > SIMPLE_ARC_TOTAL_TURN_MAX_RAD ||
    dominantDeviationPx < Math.max(SIMPLE_ARC_MIN_DEVIATION_PX, minAnchorSpacingPx * 0.4)
  ) {
    return false;
  }

  const dominantSideEnergy = Math.max(positiveDeviationEnergy, negativeDeviationEnergy);
  const opposingSideEnergy = Math.min(positiveDeviationEnergy, negativeDeviationEnergy);
  const opposingSideRatio = dominantSideEnergy > 1e-6 ? opposingSideEnergy / dominantSideEnergy : 0;
  if (opposingSideRatio > SIMPLE_ARC_OPPOSING_CHORD_SIDE_RATIO_MAX) {
    return false;
  }

  const dominantPoint = points[dominantDeviationIndex]!;
  return (
    distanceBetweenOpenStrokePoints(start, dominantPoint) >= minAnchorSpacingPx * 0.8 &&
    distanceBetweenOpenStrokePoints(end, dominantPoint) >= minAnchorSpacingPx * 0.8
  );
}

function resolveErrorThresholds(
  rdpTolerancePx: number,
  minAnchorSpacingPx: number,
  favorMinimalWaveModel: boolean
): {
  maxErrorPx: number;
  meanErrorPx: number;
} {
  const maxErrorPx = Math.max(
    rdpTolerancePx,
    minAnchorSpacingPx * (favorMinimalWaveModel ? 0.8 : 0.65)
  );
  return {
    maxErrorPx,
    meanErrorPx: Math.max(
      rdpTolerancePx * 0.45,
      maxErrorPx * (favorMinimalWaveModel ? 0.42 : 0.34)
    ),
  };
}

function evaluateCubicPoint(
  start: OpenStrokePoint,
  startHandle: OpenStrokePoint,
  endHandle: OpenStrokePoint,
  end: OpenStrokePoint,
  t: number
): OpenStrokePoint {
  const oneMinusT = 1 - t;
  const oneMinusTSquared = oneMinusT * oneMinusT;
  const tSquared = t * t;
  return {
    x:
      start.x * oneMinusTSquared * oneMinusT +
      3 * startHandle.x * oneMinusTSquared * t +
      3 * endHandle.x * oneMinusT * tSquared +
      end.x * tSquared * t,
    y:
      start.y * oneMinusTSquared * oneMinusT +
      3 * startHandle.y * oneMinusTSquared * t +
      3 * endHandle.y * oneMinusT * tSquared +
      end.y * tSquared * t,
  };
}

function distanceToPolyline(point: OpenStrokePoint, polyline: readonly OpenStrokePoint[]): number {
  if (polyline.length <= 0) {
    return 0;
  }
  if (polyline.length === 1) {
    return distanceBetweenOpenStrokePoints(point, polyline[0]!);
  }

  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 1; index < polyline.length; index += 1) {
    const start = polyline[index - 1]!;
    const end = polyline[index]!;
    bestDistance = Math.min(bestDistance, perpendicularDistanceToChord(point, start, end));
  }
  return bestDistance;
}

function createOpenPathRoles(
  anchorIndices: readonly number[],
  roleByIndex: ReadonlyMap<number, SplineAnchorRole>
): SplineAnchorRole[] {
  if (anchorIndices.length <= 0) {
    return [];
  }
  return anchorIndices.map((pointIndex, index) => {
    if (index === 0 || index === anchorIndices.length - 1) {
      return 'endpoint';
    }
    return roleByIndex.get(pointIndex) ?? 'support';
  });
}

function createTurnOnlyRoles(anchorIndices: readonly number[]): SplineAnchorRole[] {
  return anchorIndices.map((_, index) =>
    index === 0 || index === anchorIndices.length - 1 ? 'endpoint' : 'turn'
  );
}

function mapFitPoints(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[]
): OpenStrokePoint[] {
  return anchorIndices.map((index) => ({ ...points[index]! }));
}

function buildOpenFitResult(
  points: readonly OpenStrokePoint[],
  anchorIndices: number[],
  roles: SplineAnchorRole[],
  metrics: OpenStrokeFitMetrics,
  softBudgetExceeded: boolean
): OpenStrokeFitResult {
  return {
    anchorIndices,
    fitPoints: mapFitPoints(points, anchorIndices),
    roles,
    metrics,
    softBudgetExceeded,
  };
}

function isWithinThresholds(metrics: OpenStrokeFitMetrics, thresholds: OpenFitThresholds): boolean {
  return (
    metrics.maxFitErrorPx <= thresholds.maxErrorPx &&
    metrics.meanFitErrorPx <= thresholds.meanErrorPx
  );
}

function buildAnchorsForOpenStroke(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[],
  roles: readonly SplineAnchorRole[]
): SplineAnchor[] {
  const fitPoints = anchorIndices.map((index) => points[index]!);
  return buildSplineAnchorsFromSourcePoints(fitPoints, [...roles], false, {
    sourcePoints: points.map((point) => ({ x: point.x, y: point.y })),
    sourcePointIndices: [...anchorIndices],
  });
}

export function pruneRedundantSupportAnchors(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[],
  roles: readonly SplineAnchorRole[],
  thresholds: OpenFitThresholds
): {
  anchorIndices: number[];
  roles: SplineAnchorRole[];
  metrics: OpenStrokeFitMetrics;
} {
  let nextAnchorIndices = [...anchorIndices];
  let nextRoles = [...roles];
  let nextMetrics = measureSplineFitError(points, nextAnchorIndices, nextRoles);
  let changed = true;

  while (changed) {
    changed = false;
    for (let index = 1; index < nextAnchorIndices.length - 1; index += 1) {
      const currentRole = nextRoles[index];
      const previousPoint = points[nextAnchorIndices[index - 1]!]!;
      const currentPoint = points[nextAnchorIndices[index]!]!;
      const nextPoint = points[nextAnchorIndices[index + 1]!]!;
      const turnAngle = Math.abs(computeSignedTurn(previousPoint, currentPoint, nextPoint));
      const lowTurnInterior = currentRole === 'turn' && turnAngle < 0.22;
      if (currentRole !== 'support' && !lowTurnInterior) {
        continue;
      }

      const prunedAnchorIndices = nextAnchorIndices.filter(
        (_, candidateIndex) => candidateIndex !== index
      );
      const prunedRoles = nextRoles.filter((_, candidateIndex) => candidateIndex !== index);
      prunedRoles[0] = 'endpoint';
      prunedRoles[prunedRoles.length - 1] = 'endpoint';

      const prunedMetrics = measureSplineFitError(points, prunedAnchorIndices, prunedRoles);
      const prunedWithinThreshold = isWithinThresholds(prunedMetrics, thresholds);
      const isSupport = currentRole === 'support';
      const nearEndpoint = index === 1 || index === nextAnchorIndices.length - 2;
      const pruneDeltaMaxAllowance = isSupport
        ? Math.max(3.2, thresholds.maxErrorPx * (nearEndpoint ? 0.42 : 0.34))
        : Math.max(1.2, thresholds.maxErrorPx * 0.12);
      const pruneDeltaMeanAllowance = isSupport
        ? Math.max(1.1, thresholds.meanErrorPx * (nearEndpoint ? 0.34 : 0.24))
        : Math.max(0.35, thresholds.meanErrorPx * 0.14);
      const prunedNotMateriallyWorse =
        prunedMetrics.maxFitErrorPx <= nextMetrics.maxFitErrorPx + pruneDeltaMaxAllowance &&
        prunedMetrics.meanFitErrorPx <= nextMetrics.meanFitErrorPx + pruneDeltaMeanAllowance;
      if (
        prunedWithinThreshold ||
        ((currentRole === 'support' || lowTurnInterior) && prunedNotMateriallyWorse)
      ) {
        nextAnchorIndices = prunedAnchorIndices;
        nextRoles = prunedRoles;
        nextMetrics = prunedMetrics;
        changed = true;
        break;
      }
    }
  }

  return {
    anchorIndices: nextAnchorIndices,
    roles: nextRoles,
    metrics: nextMetrics,
  };
}

function buildSegmentPolyline(
  start: SplineAnchor,
  end: SplineAnchor,
  sampleCount = SEGMENT_SAMPLE_COUNT
): OpenStrokePoint[] {
  const polyline: OpenStrokePoint[] = [];
  for (let sampleIndex = 0; sampleIndex <= sampleCount; sampleIndex += 1) {
    const t = sampleIndex / sampleCount;
    polyline.push(evaluateCubicPoint(start, start.handleOut, end.handleIn, end, t));
  }
  return polyline;
}

function ensureUniqueSortedAnchorIndices(anchorIndices: readonly number[]): number[] {
  return [...new Set(anchorIndices)].sort((left, right) => left - right);
}

export function seedMinimalOpenAnchors(points: readonly OpenStrokePoint[]): number[] {
  if (points.length <= 1) {
    return [0];
  }
  if (points.length === 2) {
    return [0, 1];
  }

  const start = points[0]!;
  const end = points[points.length - 1]!;
  let dominantDeviationIndex = 1;
  let dominantDeviationPx = -1;
  for (let index = 1; index < points.length - 1; index += 1) {
    const deviationPx = perpendicularDistanceToChord(points[index]!, start, end);
    if (deviationPx > dominantDeviationPx) {
      dominantDeviationPx = deviationPx;
      dominantDeviationIndex = index;
    }
  }

  return ensureUniqueSortedAnchorIndices([0, dominantDeviationIndex, points.length - 1]);
}

export function fitOpenSplineWithAnchorIndices(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[],
  roles?: readonly SplineAnchorRole[]
): OpenStrokeFitResult {
  const resolvedAnchorIndices = ensureUniqueSortedAnchorIndices(anchorIndices);
  const resolvedRoles =
    roles && roles.length === resolvedAnchorIndices.length
      ? [...roles]
      : createTurnOnlyRoles(resolvedAnchorIndices);
  const metrics = measureSplineFitError(points, resolvedAnchorIndices, resolvedRoles);
  return buildOpenFitResult(points, resolvedAnchorIndices, resolvedRoles, metrics, false);
}

export function measureSplineFitError(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[],
  roles: readonly SplineAnchorRole[]
): OpenStrokeFitMetrics {
  if (points.length <= 0 || anchorIndices.length <= 1) {
    return {
      maxFitErrorPx: 0,
      meanFitErrorPx: 0,
      worstSegmentIndex: -1,
      worstPointIndex: -1,
      segmentErrors: [],
    };
  }

  const anchors = buildAnchorsForOpenStroke(points, anchorIndices, roles);
  const segmentErrors: SplineSegmentError[] = [];
  let totalDistance = 0;
  let totalCount = 0;
  let maxFitErrorPx = 0;
  let worstSegmentIndex = -1;
  let worstPointIndex = -1;

  for (let segmentIndex = 0; segmentIndex < anchorIndices.length - 1; segmentIndex += 1) {
    const startSourceIndex = anchorIndices[segmentIndex]!;
    const endSourceIndex = anchorIndices[segmentIndex + 1]!;
    const polyline = buildSegmentPolyline(anchors[segmentIndex]!, anchors[segmentIndex + 1]!);
    let segmentDistanceSum = 0;
    let segmentMaxDistance = 0;
    let segmentWorstPointIndex = startSourceIndex;
    const pointErrors: SegmentPointError[] = [];

    for (let pointIndex = startSourceIndex; pointIndex <= endSourceIndex; pointIndex += 1) {
      const distancePx = distanceToPolyline(points[pointIndex]!, polyline);
      pointErrors.push({ pointIndex, distancePx });
      segmentDistanceSum += distancePx;
      totalDistance += distancePx;
      totalCount += 1;
      if (distancePx > segmentMaxDistance) {
        segmentMaxDistance = distancePx;
        segmentWorstPointIndex = pointIndex;
      }
      if (distancePx > maxFitErrorPx) {
        maxFitErrorPx = distancePx;
        worstSegmentIndex = segmentIndex;
        worstPointIndex = pointIndex;
      }
    }

    segmentErrors.push({
      segmentIndex,
      startSourceIndex,
      endSourceIndex,
      maxDistancePx: segmentMaxDistance,
      meanDistancePx: pointErrors.length > 0 ? segmentDistanceSum / pointErrors.length : 0,
      worstPointIndex: segmentWorstPointIndex,
      pointErrors,
    });
  }

  return {
    maxFitErrorPx,
    meanFitErrorPx: totalCount > 0 ? totalDistance / totalCount : 0,
    worstSegmentIndex,
    worstPointIndex,
    segmentErrors,
  };
}

export function refineAnchorIndicesByMaxError(
  anchorIndices: readonly number[],
  metrics: OpenStrokeFitMetrics,
  minAnchorSpacingPx: number,
  arcInfo: OpenStrokeArcLengthInfo,
  turnCandidates: readonly TurnCandidate[]
): number[] | null {
  if (metrics.worstSegmentIndex < 0) {
    return null;
  }
  const segment = metrics.segmentErrors[metrics.worstSegmentIndex];
  if (!segment) {
    return null;
  }

  const sortedPointErrors = segment.pointErrors
    .slice()
    .sort((left, right) => right.distancePx - left.distancePx);
  const bestTurnCandidate = turnCandidates.find((candidate) => {
    if (candidate.index <= segment.startSourceIndex || candidate.index >= segment.endSourceIndex) {
      return false;
    }
    const leftArcDistance =
      (arcInfo.cumulative[candidate.index] ?? 0) -
      (arcInfo.cumulative[segment.startSourceIndex] ?? 0);
    const rightArcDistance =
      (arcInfo.cumulative[segment.endSourceIndex] ?? 0) -
      (arcInfo.cumulative[candidate.index] ?? 0);
    return (
      leftArcDistance >= Math.max(1, minAnchorSpacingPx) &&
      rightArcDistance >= Math.max(1, minAnchorSpacingPx)
    );
  });
  const bestPointError = sortedPointErrors[0];
  if (
    bestTurnCandidate &&
    bestPointError &&
    bestTurnCandidate.score >= bestPointError.distancePx * TURN_CANDIDATE_SELECTION_RATIO
  ) {
    return ensureUniqueSortedAnchorIndices([...anchorIndices, bestTurnCandidate.index]);
  }
  for (const pointError of sortedPointErrors) {
    const pointIndex = pointError.pointIndex;
    if (pointIndex <= segment.startSourceIndex || pointIndex >= segment.endSourceIndex) {
      continue;
    }

    const leftArcDistance =
      (arcInfo.cumulative[pointIndex] ?? 0) - (arcInfo.cumulative[segment.startSourceIndex] ?? 0);
    const rightArcDistance =
      (arcInfo.cumulative[segment.endSourceIndex] ?? 0) - (arcInfo.cumulative[pointIndex] ?? 0);
    if (
      leftArcDistance < Math.max(1, minAnchorSpacingPx) ||
      rightArcDistance < Math.max(1, minAnchorSpacingPx)
    ) {
      continue;
    }

    return ensureUniqueSortedAnchorIndices([...anchorIndices, pointIndex]);
  }

  return null;
}

export function fitOpenStrokeWithMinimalAnchors(
  points: readonly OpenStrokePoint[],
  {
    rdpTolerancePx,
    maxAnchors,
    minAnchorSpacingPx,
  }: {
    rdpTolerancePx: number;
    maxAnchors: number;
    minAnchorSpacingPx: number;
  }
): OpenStrokeFitResult {
  const safeMaxAnchors = Math.max(2, maxAnchors);
  const hardBudget = safeMaxAnchors + MAX_SOFT_BUDGET_OVERFLOW;
  const arcInfo = buildOpenStrokeArcLengthInfo(points);
  const turnCandidates = buildTurnCandidates(points);
  const seededWaveIndices = seedDominantWaveAnchors(
    points,
    minAnchorSpacingPx,
    arcInfo,
    Math.max(1, hardBudget - 2)
  );
  const favorMinimalWaveModel = Array.isArray(seededWaveIndices) && seededWaveIndices.length <= 5;
  if (Array.isArray(seededWaveIndices) && seededWaveIndices.length >= 4) {
    const roles = createTurnOnlyRoles(seededWaveIndices);
    const metrics = measureSplineFitError(points, seededWaveIndices, roles);
    return buildOpenFitResult(
      points,
      seededWaveIndices,
      roles,
      metrics,
      seededWaveIndices.length > safeMaxAnchors
    );
  }
  let anchorIndices = seededWaveIndices ?? seedMinimalOpenAnchors(points);
  const roleByIndex = new Map<number, SplineAnchorRole>();
  for (let index = 0; index < anchorIndices.length; index += 1) {
    const pointIndex = anchorIndices[index]!;
    if (index === 0 || index === anchorIndices.length - 1) {
      roleByIndex.set(pointIndex, 'endpoint');
      continue;
    }
    roleByIndex.set(pointIndex, 'turn');
  }
  const buildRoles = () => createOpenPathRoles(anchorIndices, roleByIndex);
  if (favorMinimalWaveModel) {
    const roles = createTurnOnlyRoles(anchorIndices);
    const metrics = measureSplineFitError(points, anchorIndices, roles);
    return buildOpenFitResult(points, anchorIndices, roles, metrics, false);
  }
  if (
    anchorIndices.length === 3 &&
    shouldKeepMinimalThreeAnchorModel(points, anchorIndices[1]!, minAnchorSpacingPx)
  ) {
    const roles = buildRoles();
    const metrics = measureSplineFitError(points, anchorIndices, roles);
    return buildOpenFitResult(points, anchorIndices, roles, metrics, false);
  }

  const thresholds = resolveErrorThresholds(
    rdpTolerancePx,
    minAnchorSpacingPx,
    favorMinimalWaveModel
  );
  let roles = buildRoles();
  let metrics = measureSplineFitError(points, anchorIndices, roles);

  while (
    anchorIndices.length < hardBudget &&
    (metrics.maxFitErrorPx > thresholds.maxErrorPx ||
      metrics.meanFitErrorPx > thresholds.meanErrorPx)
  ) {
    const refined = refineAnchorIndicesByMaxError(
      anchorIndices,
      metrics,
      minAnchorSpacingPx,
      arcInfo,
      turnCandidates
    );
    if (!refined || refined.length === anchorIndices.length) {
      break;
    }
    const addedIndex = refined.find((index) => !anchorIndices.includes(index));
    if (typeof addedIndex === 'number') {
      const addedAsTurn = turnCandidates.some((candidate) => candidate.index === addedIndex);
      roleByIndex.set(addedIndex, addedAsTurn ? 'turn' : 'support');
    }
    anchorIndices = refined;
    roles = buildRoles();
    metrics = measureSplineFitError(points, anchorIndices, roles);
  }

  const pruned = pruneRedundantSupportAnchors(points, anchorIndices, roles, thresholds);
  anchorIndices = pruned.anchorIndices;
  roles = pruned.roles;
  metrics = pruned.metrics;

  return buildOpenFitResult(
    points,
    anchorIndices,
    roles,
    metrics,
    anchorIndices.length > safeMaxAnchors
  );
}
