import type { SplineAnchor, SplineAnchorKind, SplineAnchorRole } from './types';

export interface SplineSourcePoint {
  x: number;
  y: number;
}

export interface OpenSplineAnchorBuildOptions {
  sourcePoints?: SplineSourcePoint[];
  sourcePointIndices?: number[];
}

const TURN_ROLE_MIN_ANGLE = 0.34;
const SUPPORT_HANDLE_LENGTH_RATIO = 0.3;
const MIN_HANDLE_LENGTH = 0.01;
const INTERIOR_HANDLE_MIN_PX = 3.5;
const INTERIOR_HANDLE_MIN_RATIO = 0.16;
const HANDLE_LENGTH_MAX_RATIO = 0.9;
const OPEN_CURVATURE_WINDOW_PX = 12;
const OPEN_CURVATURE_DAMPING = 8;
const OPEN_CURVATURE_MIN_SCALE = 0.18;
const OPEN_CURVATURE_MAX_SCALE = 0.82;
const OPEN_FOLD_SHRINK_RATIO = 0.8;
const OPEN_FOLD_CHECK_SAMPLES = 8;

interface ArcLengthInfo {
  cumulative: number[];
  total: number;
}

interface HandleLengths {
  handleInLength: number;
  handleOutLength: number;
}

interface HandleLengthBounds {
  min: number;
  max: number;
}

interface OpenHandleBuildOptions {
  sourcePoints?: readonly SplineSourcePoint[];
  sourceIndex?: number;
}

interface SourceArcContext {
  arcInfo: ArcLengthInfo;
  clampedIndex: number;
  centerArc: number;
}

function distance(a: SplineSourcePoint, b: SplineSourcePoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeVector(x: number, y: number): SplineSourcePoint | null {
  const length = Math.hypot(x, y);
  if (length <= 1e-6) {
    return null;
  }
  return {
    x: x / length,
    y: y / length,
  };
}

function scaleVector(vector: SplineSourcePoint, scalar: number): SplineSourcePoint {
  return {
    x: vector.x * scalar,
    y: vector.y * scalar,
  };
}

function dot(a: SplineSourcePoint, b: SplineSourcePoint): number {
  return a.x * b.x + a.y * b.y;
}

function computeSignedTurn(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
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
  const cross = inDx * outDy - inDy * outDx;
  const dotValue = inDx * outDx + inDy * outDy;
  return Math.atan2(cross, dotValue);
}

function computeTurnAngle(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
): number {
  return Math.abs(computeSignedTurn(previous, point, next));
}

function buildArcLengthInfo(points: readonly SplineSourcePoint[]): ArcLengthInfo {
  const cumulative = new Array<number>(points.length).fill(0);
  if (points.length <= 1) {
    return { cumulative, total: 0 };
  }

  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distance(points[index - 1]!, points[index]!);
    cumulative[index] = total;
  }
  return { cumulative, total };
}

function createSourceArcContext(
  sourcePoints: readonly SplineSourcePoint[],
  sourceIndex: number
): SourceArcContext {
  const arcInfo = buildArcLengthInfo(sourcePoints);
  const clampedIndex = clamp(sourceIndex, 0, sourcePoints.length - 1);
  return {
    arcInfo,
    clampedIndex,
    centerArc: arcInfo.cumulative[clampedIndex] ?? 0,
  };
}

function findNearestIndexByArcTarget(
  arcInfo: ArcLengthInfo,
  targetArcLength: number,
  fallbackIndex: number
): number {
  let bestIndex = clamp(fallbackIndex, 0, arcInfo.cumulative.length - 1);
  let bestDistance = Math.abs((arcInfo.cumulative[bestIndex] ?? 0) - targetArcLength);
  for (let index = 0; index < arcInfo.cumulative.length; index += 1) {
    const distanceToTarget = Math.abs((arcInfo.cumulative[index] ?? 0) - targetArcLength);
    if (distanceToTarget < bestDistance) {
      bestIndex = index;
      bestDistance = distanceToTarget;
    }
  }
  return bestIndex;
}

function resolveHandleLengthBounds(segmentLength: number, maxRatio: number): HandleLengthBounds {
  const max = Math.max(MIN_HANDLE_LENGTH, segmentLength * maxRatio);
  return {
    max,
    min: Math.min(
      max,
      Math.max(MIN_HANDLE_LENGTH, INTERIOR_HANDLE_MIN_PX, segmentLength * INTERIOR_HANDLE_MIN_RATIO)
    ),
  };
}

function createPointAlongTangent(
  origin: SplineSourcePoint,
  tangent: SplineSourcePoint,
  length: number,
  direction: -1 | 1
): SplineSourcePoint {
  return {
    x: origin.x + tangent.x * length * direction,
    y: origin.y + tangent.y * length * direction,
  };
}

function resolveTurnHandleRatio(
  turnAngle: number,
  previousDistance: number,
  nextDistance: number
): number {
  const turnSeverity = clamp(turnAngle / Math.PI, 0, 1);
  const shortSegment = Math.max(MIN_HANDLE_LENGTH, Math.min(previousDistance, nextDistance));
  const longSegment = Math.max(shortSegment, Math.max(previousDistance, nextDistance));
  const balance = shortSegment / longSegment;
  const averageSegment = Math.max(MIN_HANDLE_LENGTH, (previousDistance + nextDistance) * 0.5);
  const curvatureDensity = turnAngle / averageSegment;
  const curvatureScale = clamp(1 / (1 + curvatureDensity * 18), 0.42, 1);
  return clamp(
    (0.74 * (1 - turnSeverity) + 0.14 * turnSeverity) * (0.82 + balance * 0.18) * curvatureScale,
    0.12,
    0.68
  );
}

function normalizeOpenBlueprint(
  points: SplineSourcePoint[],
  roles: SplineAnchorRole[]
): { points: SplineSourcePoint[]; roles: SplineAnchorRole[] } {
  if (points.length >= 2) {
    return { points, roles };
  }
  if (points.length === 1) {
    const point = points[0]!;
    return {
      points: [point, { x: point.x + 0.01, y: point.y + 0.01 }],
      roles: ['endpoint', 'endpoint'],
    };
  }
  return { points: [], roles: [] };
}

function normalizeClosedBlueprint(
  points: SplineSourcePoint[],
  roles: SplineAnchorRole[]
): { points: SplineSourcePoint[]; roles: SplineAnchorRole[] } {
  if (points.length >= 3) {
    return { points, roles };
  }
  if (points.length === 2) {
    const start = points[0]!;
    const end = points[1]!;
    return {
      points: [start, end, { x: (start.x + end.x) * 0.5, y: (start.y + end.y) * 0.5 + 0.01 }],
      roles: [roles[0] ?? 'turn', roles[1] ?? 'turn', 'turn'],
    };
  }
  if (points.length === 1) {
    const point = points[0]!;
    return {
      points: [point, { x: point.x + 0.01, y: point.y }, { x: point.x, y: point.y + 0.01 }],
      roles: ['turn', 'turn', 'turn'],
    };
  }
  return { points: [], roles: [] };
}

function buildMirroredHandles(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint,
  ratio: number
): { handleIn: SplineSourcePoint; handleOut: SplineSourcePoint } {
  const tangent = normalizeVector(next.x - previous.x, next.y - previous.y) ??
    normalizeVector(next.x - point.x, next.y - point.y) ??
    normalizeVector(point.x - previous.x, point.y - previous.y) ?? { x: 1, y: 0 };
  const previousDistance = distance(previous, point);
  const nextDistance = distance(point, next);
  const shortSegment = Math.max(MIN_HANDLE_LENGTH, Math.min(previousDistance, nextDistance));
  const maxAllowedLength = Math.max(MIN_HANDLE_LENGTH, shortSegment * HANDLE_LENGTH_MAX_RATIO);
  const minVisibleLength = Math.min(
    maxAllowedLength,
    Math.max(MIN_HANDLE_LENGTH, INTERIOR_HANDLE_MIN_PX, shortSegment * INTERIOR_HANDLE_MIN_RATIO)
  );
  const handleLength = clamp(shortSegment * ratio, minVisibleLength, maxAllowedLength);
  return {
    handleIn: {
      x: point.x - tangent.x * handleLength,
      y: point.y - tangent.y * handleLength,
    },
    handleOut: {
      x: point.x + tangent.x * handleLength,
      y: point.y + tangent.y * handleLength,
    },
  };
}

function evaluateCubicPoint(
  start: SplineSourcePoint,
  startHandle: SplineSourcePoint,
  endHandle: SplineSourcePoint,
  end: SplineSourcePoint,
  t: number
): SplineSourcePoint {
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

function buildLocalTangent(
  sourcePoints: readonly SplineSourcePoint[],
  sourceIndex: number,
  point: SplineSourcePoint,
  previousAnchor: SplineSourcePoint,
  nextAnchor: SplineSourcePoint
): SplineSourcePoint {
  const chordTangent = normalizeVector(
    nextAnchor.x - previousAnchor.x,
    nextAnchor.y - previousAnchor.y
  ) ??
    normalizeVector(nextAnchor.x - point.x, nextAnchor.y - point.y) ??
    normalizeVector(point.x - previousAnchor.x, point.y - previousAnchor.y) ?? { x: 1, y: 0 };

  if (sourcePoints.length <= 2) {
    return chordTangent;
  }

  const { arcInfo, centerArc } = createSourceArcContext(sourcePoints, sourceIndex);
  const leftIndex = findNearestIndexByArcTarget(
    arcInfo,
    Math.max(0, centerArc - OPEN_CURVATURE_WINDOW_PX),
    Math.max(0, sourceIndex - 1)
  );
  const rightIndex = findNearestIndexByArcTarget(
    arcInfo,
    Math.min(arcInfo.total, centerArc + OPEN_CURVATURE_WINDOW_PX),
    Math.min(sourcePoints.length - 1, sourceIndex + 1)
  );
  const localTangent =
    normalizeVector(
      sourcePoints[rightIndex]!.x - sourcePoints[leftIndex]!.x,
      sourcePoints[rightIndex]!.y - sourcePoints[leftIndex]!.y
    ) ?? chordTangent;
  if (!localTangent) {
    return chordTangent;
  }

  const alignedLocal =
    dot(localTangent, chordTangent) >= 0
      ? localTangent
      : { x: -localTangent.x, y: -localTangent.y };
  return (
    normalizeVector(
      alignedLocal.x * 0.65 + chordTangent.x * 0.35,
      alignedLocal.y * 0.65 + chordTangent.y * 0.35
    ) ?? alignedLocal
  );
}

function computeSideCurvatureDensity(
  sourcePoints: readonly SplineSourcePoint[],
  sourceIndex: number,
  side: 'left' | 'right'
): number {
  if (sourcePoints.length <= 2) {
    return 0;
  }
  const { arcInfo, centerArc } = createSourceArcContext(sourcePoints, sourceIndex);
  const targetArc =
    side === 'left'
      ? Math.max(0, centerArc - OPEN_CURVATURE_WINDOW_PX)
      : Math.min(arcInfo.total, centerArc + OPEN_CURVATURE_WINDOW_PX);
  const boundaryIndex = findNearestIndexByArcTarget(
    arcInfo,
    targetArc,
    side === 'left'
      ? Math.max(0, sourceIndex - 1)
      : Math.min(sourcePoints.length - 1, sourceIndex + 1)
  );
  const startIndex = Math.min(boundaryIndex, sourceIndex);
  const endIndex = Math.max(boundaryIndex, sourceIndex);
  if (endIndex - startIndex < 2) {
    return 0;
  }

  let totalTurn = 0;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    totalTurn += Math.abs(
      computeSignedTurn(sourcePoints[index - 1]!, sourcePoints[index]!, sourcePoints[index + 1]!)
    );
  }
  const arcLength = Math.max(
    1e-3,
    Math.abs((arcInfo.cumulative[endIndex] ?? 0) - (arcInfo.cumulative[startIndex] ?? 0))
  );
  return totalTurn / arcLength;
}

function computeLocalSourceTurnAngle(
  sourcePoints: readonly SplineSourcePoint[],
  sourceIndex: number
): number {
  if (sourcePoints.length <= 2) {
    return 0;
  }
  const { arcInfo, clampedIndex, centerArc } = createSourceArcContext(sourcePoints, sourceIndex);
  const leftIndex = findNearestIndexByArcTarget(
    arcInfo,
    Math.max(0, centerArc - OPEN_CURVATURE_WINDOW_PX),
    Math.max(0, clampedIndex - 1)
  );
  const rightIndex = findNearestIndexByArcTarget(
    arcInfo,
    Math.min(arcInfo.total, centerArc + OPEN_CURVATURE_WINDOW_PX),
    Math.min(sourcePoints.length - 1, clampedIndex + 1)
  );
  if (leftIndex >= clampedIndex || rightIndex <= clampedIndex || leftIndex === rightIndex) {
    return 0;
  }
  return Math.abs(
    computeSignedTurn(
      sourcePoints[leftIndex]!,
      sourcePoints[clampedIndex]!,
      sourcePoints[rightIndex]!
    )
  );
}

function resolveHandleLengths(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint,
  sourcePoints: readonly SplineSourcePoint[] | undefined,
  sourceIndex: number | undefined
): HandleLengths {
  const previousDistance = distance(previous, point);
  const nextDistance = distance(point, next);
  const previousBounds = resolveHandleLengthBounds(previousDistance, HANDLE_LENGTH_MAX_RATIO);
  const nextBounds = resolveHandleLengthBounds(nextDistance, HANDLE_LENGTH_MAX_RATIO);

  if (!sourcePoints || sourceIndex === undefined) {
    const baseRatio = resolveTurnHandleRatio(
      computeTurnAngle(previous, point, next),
      previousDistance,
      nextDistance
    );
    return {
      handleInLength: clamp(previousDistance * baseRatio, previousBounds.min, previousBounds.max),
      handleOutLength: clamp(nextDistance * baseRatio, nextBounds.min, nextBounds.max),
    };
  }

  const anchorTurnAngle = computeTurnAngle(previous, point, next);
  const sourceTurnAngle = computeLocalSourceTurnAngle(sourcePoints, sourceIndex);
  const baseRatio = resolveTurnHandleRatio(
    Math.max(anchorTurnAngle, sourceTurnAngle),
    previousDistance,
    nextDistance
  );
  const leftDensity = computeSideCurvatureDensity(sourcePoints, sourceIndex, 'left');
  const rightDensity = computeSideCurvatureDensity(sourcePoints, sourceIndex, 'right');
  const leftScale = clamp(
    1 / (1 + leftDensity * OPEN_CURVATURE_DAMPING),
    OPEN_CURVATURE_MIN_SCALE,
    OPEN_CURVATURE_MAX_SCALE
  );
  const rightScale = clamp(
    1 / (1 + rightDensity * OPEN_CURVATURE_DAMPING),
    OPEN_CURVATURE_MIN_SCALE,
    OPEN_CURVATURE_MAX_SCALE
  );
  return {
    handleInLength: clamp(
      previousDistance * baseRatio * leftScale,
      previousBounds.min,
      previousBounds.max
    ),
    handleOutLength: clamp(nextDistance * baseRatio * rightScale, nextBounds.min, nextBounds.max),
  };
}

function buildOpenTurnHandles(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint,
  sourcePoints: readonly SplineSourcePoint[] | undefined,
  sourceIndex: number | undefined
): { handleIn: SplineSourcePoint; handleOut: SplineSourcePoint } {
  const tangent = buildLocalTangent(
    sourcePoints && sourcePoints.length > 1 ? sourcePoints : [previous, point, next],
    sourceIndex ?? 1,
    point,
    previous,
    next
  );
  const lengths = resolveHandleLengths(previous, point, next, sourcePoints, sourceIndex);
  let handleInLength = lengths.handleInLength;
  let handleOutLength = lengths.handleOutLength;

  const prevChord = normalizeVector(point.x - previous.x, point.y - previous.y);
  const nextChord = normalizeVector(next.x - point.x, next.y - point.y);
  if (prevChord && dot(scaleVector(tangent, -1), prevChord) < 0) {
    handleInLength *= OPEN_FOLD_SHRINK_RATIO;
  }
  if (nextChord && dot(tangent, nextChord) < 0) {
    handleOutLength *= OPEN_FOLD_SHRINK_RATIO;
  }

  let handleIn = createPointAlongTangent(point, tangent, handleInLength, -1);
  let handleOut = createPointAlongTangent(point, tangent, handleOutLength, 1);

  const minHandleInLength = Math.max(
    MIN_HANDLE_LENGTH,
    Math.min(handleInLength, INTERIOR_HANDLE_MIN_PX)
  );
  const minHandleOutLength = Math.max(
    MIN_HANDLE_LENGTH,
    Math.min(handleOutLength, INTERIOR_HANDLE_MIN_PX)
  );

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const previousSegmentHasFold = hasMonotonicityFold(previous, handleIn, point, point);
    const nextSegmentHasFold = hasMonotonicityFold(point, point, handleOut, next);
    if (!previousSegmentHasFold && !nextSegmentHasFold) {
      break;
    }
    if (handleInLength >= handleOutLength && handleInLength > minHandleInLength) {
      handleInLength = Math.max(minHandleInLength, handleInLength * OPEN_FOLD_SHRINK_RATIO);
      handleIn = createPointAlongTangent(point, tangent, handleInLength, -1);
      continue;
    }
    if (handleOutLength > minHandleOutLength) {
      handleOutLength = Math.max(minHandleOutLength, handleOutLength * OPEN_FOLD_SHRINK_RATIO);
      handleOut = createPointAlongTangent(point, tangent, handleOutLength, 1);
      continue;
    }
    break;
  }

  return { handleIn, handleOut };
}

function buildOpenSupportHandles(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
): { handleIn: SplineSourcePoint; handleOut: SplineSourcePoint } {
  const tangent = normalizeVector(next.x - previous.x, next.y - previous.y) ??
    normalizeVector(next.x - point.x, next.y - point.y) ??
    normalizeVector(point.x - previous.x, point.y - previous.y) ?? { x: 1, y: 0 };
  const previousDistance = distance(previous, point);
  const nextDistance = distance(point, next);
  const previousBounds = resolveHandleLengthBounds(previousDistance, 0.42);
  const nextBounds = resolveHandleLengthBounds(nextDistance, 0.42);
  let previousLength = clamp(previousDistance * 0.18, previousBounds.min, previousBounds.max);
  let nextLength = clamp(nextDistance * 0.18, nextBounds.min, nextBounds.max);

  const prevChord = normalizeVector(point.x - previous.x, point.y - previous.y);
  const nextChord = normalizeVector(next.x - point.x, next.y - point.y);
  if (prevChord && dot(scaleVector(tangent, -1), prevChord) < 0) {
    previousLength = Math.max(previousBounds.min, previousLength * OPEN_FOLD_SHRINK_RATIO);
  }
  if (nextChord && dot(tangent, nextChord) < 0) {
    nextLength = Math.max(nextBounds.min, nextLength * OPEN_FOLD_SHRINK_RATIO);
  }

  return {
    handleIn: createPointAlongTangent(point, tangent, previousLength, -1),
    handleOut: createPointAlongTangent(point, tangent, nextLength, 1),
  };
}

function hasMonotonicityFold(
  start: SplineSourcePoint,
  startHandle: SplineSourcePoint,
  endHandle: SplineSourcePoint,
  end: SplineSourcePoint
): boolean {
  const chord = normalizeVector(end.x - start.x, end.y - start.y);
  if (!chord) {
    return false;
  }
  let previousProjection = 0;
  for (let sampleIndex = 1; sampleIndex <= OPEN_FOLD_CHECK_SAMPLES; sampleIndex += 1) {
    const point = evaluateCubicPoint(
      start,
      startHandle,
      endHandle,
      end,
      sampleIndex / OPEN_FOLD_CHECK_SAMPLES
    );
    const projection = dot({ x: point.x - start.x, y: point.y - start.y }, chord);
    if (projection + 1e-4 < previousProjection) {
      return true;
    }
    previousProjection = projection;
  }
  return false;
}

function buildAnchorHandles(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint,
  role: SplineAnchorRole,
  closed: boolean,
  isEndpoint: boolean,
  options: OpenHandleBuildOptions
): { handleIn: SplineSourcePoint; handleOut: SplineSourcePoint; kind: SplineAnchorKind } {
  if (!closed && isEndpoint) {
    return {
      handleIn: { ...point },
      handleOut: { ...point },
      kind: 'smooth',
    };
  }

  if (!closed) {
    if (role === 'support') {
      return {
        ...buildOpenSupportHandles(previous, point, next),
        kind: 'smooth',
      };
    }
    return {
      ...buildOpenTurnHandles(previous, point, next, options.sourcePoints, options.sourceIndex),
      kind: 'smooth',
    };
  }

  if (role === 'turn') {
    const turnAngle = computeTurnAngle(previous, point, next);
    const lengthRatio = resolveTurnHandleRatio(
      turnAngle,
      distance(previous, point),
      distance(point, next)
    );
    return {
      ...buildMirroredHandles(previous, point, next, lengthRatio),
      kind: 'smooth',
    };
  }

  return {
    ...buildMirroredHandles(previous, point, next, SUPPORT_HANDLE_LENGTH_RATIO),
    kind: 'smooth',
  };
}

function buildAnchorsFromBlueprint(
  points: SplineSourcePoint[],
  roles: SplineAnchorRole[],
  closed: boolean,
  options?: OpenSplineAnchorBuildOptions
): SplineAnchor[] {
  const count = points.length;
  if (count === 0) {
    return [];
  }

  const resolvePoint = (index: number): SplineSourcePoint => {
    if (closed) {
      return points[(index + count) % count]!;
    }
    return points[clamp(index, 0, count - 1)]!;
  };

  return points.map((point, index) => {
    const previous = resolvePoint(index - 1);
    const next = resolvePoint(index + 1);
    const role = roles[index] ?? 'turn';
    const isEndpoint = !closed && (index === 0 || index === count - 1);
    const { handleIn, handleOut, kind } = buildAnchorHandles(
      previous,
      point,
      next,
      role,
      closed,
      isEndpoint,
      {
        sourcePoints: options?.sourcePoints,
        sourceIndex: options?.sourcePointIndices?.[index],
      }
    );

    return {
      id: `anchor-${index}`,
      x: point.x,
      y: point.y,
      handleIn,
      handleOut,
      kind,
      role,
    } satisfies SplineAnchor;
  });
}

export function buildSplineAnchorsFromSourcePoints(
  points: SplineSourcePoint[],
  roles: SplineAnchorRole[],
  closed: boolean,
  options?: OpenSplineAnchorBuildOptions
): SplineAnchor[] {
  const blueprint = closed
    ? normalizeClosedBlueprint(points, roles)
    : normalizeOpenBlueprint(points, roles);
  return buildAnchorsFromBlueprint(blueprint.points, blueprint.roles, closed, options);
}

export function isTurnRoleFromGeometry(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
): boolean {
  return computeTurnAngle(previous, point, next) >= TURN_ROLE_MIN_ANGLE * 1.05;
}
