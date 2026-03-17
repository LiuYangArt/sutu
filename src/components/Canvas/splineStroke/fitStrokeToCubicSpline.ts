import type { SplineAnchor, SplineFitResult, StrokeCapturePoint } from './types';
import {
  buildSplineAnchorsFromSourcePoints,
  type SplineSourcePoint,
} from './fitStrokeToCubicSplineAnchors';
import { fitOpenStrokeWithMinimalAnchors } from './openStrokeFit';
import { resampleStrokeByArcLength } from './openStrokeResample';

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
const DEFAULT_OPEN_RESAMPLE_STEP_PX = 3;
const DUPLICATE_EPSILON_PX = 0.35;
const FORCE_CLOSE_NEAR_LOOP_ENDPOINT_RATIO_MAX = 0.1;
const FORCE_CLOSE_NEAR_LOOP_TOTAL_TURN_MIN_RAD = Math.PI;
const FORCE_CLOSE_NEAR_LOOP_MIN_PATH_LENGTH_PX = 72;
const ELLIPSE_ARC_KAPPA = (4 / 3) * Math.tan(Math.PI / 8);
const ELLIPSE_MIN_RADIUS_PX = 4;

type Point2D = SplineSourcePoint;

interface OpenStrokeTurnProfile {
  totalAbsTurnRad: number;
  pathLength: number;
  endpointRatio: number;
}

interface Vec2 {
  x: number;
  y: number;
}

interface ScalarBounds {
  min: number;
  max: number;
}

function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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
  const dotValue = inDx * outDx + inDy * outDy;
  return Math.atan2(cross, dotValue);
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
  if (points.length <= 1) {
    return points.slice();
  }
  const result: Point2D[] = [points[0]!];
  for (let index = 1; index < points.length; index += 1) {
    const current = points[index]!;
    if (distance(current, result[result.length - 1]!) <= DUPLICATE_EPSILON_PX) {
      continue;
    }
    result.push(current);
  }
  return result;
}

function computePathLength(points: Point2D[], closed: boolean): number {
  if (points.length <= 1) {
    return 0;
  }
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distance(points[index - 1]!, points[index]!);
  }
  if (closed) {
    total += distance(points[points.length - 1]!, points[0]!);
  }
  return total;
}

function smoothPoints(points: Point2D[], closed: boolean, passes: number): Point2D[] {
  if (passes <= 0 || points.length <= 2) {
    return points.slice();
  }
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

function buildOpenStrokeTurnProfile(points: Point2D[]): OpenStrokeTurnProfile {
  const pathLength = computePathLength(points, false);
  const endpointDistance = distance(points[0]!, points[points.length - 1]!);
  const endpointRatio = pathLength > 1e-6 ? endpointDistance / pathLength : 1;

  let totalAbsTurnRad = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    totalAbsTurnRad += Math.abs(
      computeSignedTurn(points[index - 1]!, points[index]!, points[index + 1]!)
    );
  }

  return {
    totalAbsTurnRad,
    pathLength,
    endpointRatio,
  };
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

function buildEmptyFitResult(): SplineFitResult {
  return {
    path: { anchors: [], closed: false },
    autoClosed: false,
    canConvertToCircle: false,
    convertedToCircle: false,
    originalPointCount: 0,
    simplifiedPointCount: 0,
    resampledPointCount: 0,
    smoothedPointCount: 0,
    anchorCount: 0,
    maxFitErrorPx: 0,
    meanFitErrorPx: 0,
    softBudgetExceeded: false,
  };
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
    return buildEmptyFitResult();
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

  if (resolvedClosed) {
    const smoothed = smoothPoints(basePoints, true, Math.max(0, smoothingPasses));
    const simplified = simplifyRdp(smoothed, Math.max(0, rdpTolerancePx));
    const fitPoints = buildClosedFallbackPoints(smoothed, Math.max(3, maxAnchors));
    const anchors = buildSplineAnchorsFromSourcePoints(
      fitPoints,
      new Array(fitPoints.length).fill('turn'),
      true
    );
    return {
      path: {
        anchors,
        closed: true,
      },
      autoClosed,
      canConvertToCircle: false,
      convertedToCircle: false,
      originalPointCount: sanitized.length,
      simplifiedPointCount: simplified.length,
      resampledPointCount: basePoints.length,
      smoothedPointCount: smoothed.length,
      anchorCount: anchors.length,
      maxFitErrorPx: 0,
      meanFitErrorPx: 0,
      softBudgetExceeded: false,
    };
  }

  const resampled = resampleStrokeByArcLength(basePoints, DEFAULT_OPEN_RESAMPLE_STEP_PX);
  const smoothed = smoothPoints(resampled, false, Math.max(0, smoothingPasses));
  const openProfile = smoothed.length > 3 ? buildOpenStrokeTurnProfile(smoothed) : null;
  const canConvertToCircle = openProfile ? shouldForceCloseNearLoop(openProfile) : false;
  const convertedToCircle = canConvertToCircle && preferNearLoopEllipse;

  if (convertedToCircle) {
    const anchors = buildClosedEllipseAnchors(smoothed);
    return {
      path: {
        anchors,
        closed: true,
      },
      autoClosed: autoClosed || convertedToCircle,
      canConvertToCircle,
      convertedToCircle,
      originalPointCount: sanitized.length,
      simplifiedPointCount: smoothed.length,
      resampledPointCount: resampled.length,
      smoothedPointCount: smoothed.length,
      anchorCount: anchors.length,
      maxFitErrorPx: 0,
      meanFitErrorPx: 0,
      softBudgetExceeded: false,
    };
  }

  if (smoothed.length <= 2) {
    const anchors = buildSplineAnchorsFromSourcePoints(
      smoothed.slice(),
      smoothed.length === 1 ? ['endpoint'] : ['endpoint', 'endpoint'],
      false,
      {
        sourcePoints: smoothed,
        sourcePointIndices: smoothed.map((_, index) => index),
      }
    );
    return {
      path: {
        anchors,
        closed: false,
      },
      autoClosed,
      canConvertToCircle,
      convertedToCircle: false,
      originalPointCount: sanitized.length,
      simplifiedPointCount: smoothed.length,
      resampledPointCount: resampled.length,
      smoothedPointCount: smoothed.length,
      anchorCount: anchors.length,
      maxFitErrorPx: 0,
      meanFitErrorPx: 0,
      softBudgetExceeded: false,
    };
  }

  const openFit = fitOpenStrokeWithMinimalAnchors(smoothed, {
    rdpTolerancePx: Math.max(0, rdpTolerancePx),
    maxAnchors: Math.max(2, maxAnchors),
    minAnchorSpacingPx: Math.max(0, minAnchorSpacingPx),
  });
  const anchors = buildSplineAnchorsFromSourcePoints(
    openFit.fitPoints.map((point) => ({ x: point.x, y: point.y })),
    openFit.fitPoints.map((_, index) =>
      index === 0 || index === openFit.fitPoints.length - 1 ? 'endpoint' : 'turn'
    ),
    false,
    {
      sourcePoints: smoothed,
      sourcePointIndices: openFit.anchorIndices,
    }
  );

  return {
    path: {
      anchors,
      closed: false,
    },
    autoClosed,
    canConvertToCircle,
    convertedToCircle: false,
    originalPointCount: sanitized.length,
    simplifiedPointCount: smoothed.length,
    resampledPointCount: resampled.length,
    smoothedPointCount: smoothed.length,
    anchorCount: anchors.length,
    maxFitErrorPx: openFit.metrics.maxFitErrorPx,
    meanFitErrorPx: openFit.metrics.meanFitErrorPx,
    softBudgetExceeded: openFit.softBudgetExceeded,
  };
}
