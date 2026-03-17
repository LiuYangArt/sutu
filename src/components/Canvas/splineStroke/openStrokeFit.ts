import { buildSplineAnchorsFromSourcePoints } from './fitStrokeToCubicSplineAnchors';
import {
  buildOpenStrokeArcLengthInfo,
  distanceBetweenOpenStrokePoints,
  type OpenStrokeArcLengthInfo,
  type OpenStrokePoint,
} from './openStrokeResample';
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
  metrics: OpenStrokeFitMetrics;
  softBudgetExceeded: boolean;
}

const SEGMENT_SAMPLE_COUNT = 24;
const MAX_SOFT_BUDGET_OVERFLOW = 2;
const SIMPLE_ARC_ENDPOINT_RATIO_MIN = 0.24;
const SIMPLE_ARC_OPPOSING_CHORD_SIDE_RATIO_MAX = 0.18;
const SIMPLE_ARC_MIN_DEVIATION_PX = 6;
const SIMPLE_ARC_TOTAL_TURN_MIN_RAD = 0.28;
const SIMPLE_ARC_TOTAL_TURN_MAX_RAD = Math.PI * 2.35;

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
  minAnchorSpacingPx: number
): {
  maxErrorPx: number;
  meanErrorPx: number;
} {
  const maxErrorPx = Math.max(rdpTolerancePx, minAnchorSpacingPx * 0.65);
  return {
    maxErrorPx,
    meanErrorPx: Math.max(rdpTolerancePx * 0.45, maxErrorPx * 0.34),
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

function createOpenPathRoles(anchorCount: number): SplineAnchorRole[] {
  if (anchorCount <= 0) {
    return [];
  }
  return new Array<SplineAnchorRole>(anchorCount)
    .fill('turn')
    .map((role, index) => (index === 0 || index === anchorCount - 1 ? 'endpoint' : role));
}

function buildAnchorsForOpenStroke(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[]
): SplineAnchor[] {
  const fitPoints = anchorIndices.map((index) => points[index]!);
  return buildSplineAnchorsFromSourcePoints(
    fitPoints,
    createOpenPathRoles(fitPoints.length),
    false,
    {
      sourcePoints: points.map((point) => ({ x: point.x, y: point.y })),
      sourcePointIndices: [...anchorIndices],
    }
  );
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
  anchorIndices: readonly number[]
): OpenStrokeFitResult {
  const resolvedAnchorIndices = ensureUniqueSortedAnchorIndices(anchorIndices);
  const fitPoints = resolvedAnchorIndices.map((index) => ({ ...points[index]! }));
  const metrics = measureSplineFitError(points, resolvedAnchorIndices);
  return {
    anchorIndices: resolvedAnchorIndices,
    fitPoints,
    metrics,
    softBudgetExceeded: false,
  };
}

export function measureSplineFitError(
  points: readonly OpenStrokePoint[],
  anchorIndices: readonly number[]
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

  const anchors = buildAnchorsForOpenStroke(points, anchorIndices);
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
  arcInfo: OpenStrokeArcLengthInfo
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
  let anchorIndices = seedMinimalOpenAnchors(points);
  if (
    anchorIndices.length === 3 &&
    shouldKeepMinimalThreeAnchorModel(points, anchorIndices[1]!, minAnchorSpacingPx)
  ) {
    const metrics = measureSplineFitError(points, anchorIndices);
    return {
      anchorIndices,
      fitPoints: anchorIndices.map((index) => ({ ...points[index]! })),
      metrics,
      softBudgetExceeded: false,
    };
  }

  const thresholds = resolveErrorThresholds(rdpTolerancePx, minAnchorSpacingPx);
  let metrics = measureSplineFitError(points, anchorIndices);

  while (
    anchorIndices.length < hardBudget &&
    (metrics.maxFitErrorPx > thresholds.maxErrorPx ||
      metrics.meanFitErrorPx > thresholds.meanErrorPx)
  ) {
    const refined = refineAnchorIndicesByMaxError(
      anchorIndices,
      metrics,
      minAnchorSpacingPx,
      arcInfo
    );
    if (!refined || refined.length === anchorIndices.length) {
      break;
    }
    anchorIndices = refined;
    metrics = measureSplineFitError(points, anchorIndices);
  }

  return {
    anchorIndices,
    fitPoints: anchorIndices.map((index) => ({ ...points[index]! })),
    metrics,
    softBudgetExceeded: anchorIndices.length > safeMaxAnchors,
  };
}
