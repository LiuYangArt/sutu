import type { SplineAnchor, SplineAnchorKind, SplineAnchorRole } from './types';

export interface SplineSourcePoint {
  x: number;
  y: number;
}

const TURN_ROLE_MIN_ANGLE = 0.34;
const TURN_HANDLE_RATIO_MAX = 0.68;
const TURN_HANDLE_RATIO_MIN = 0.26;
const SUPPORT_HANDLE_LENGTH_RATIO = 0.3;
const MIN_HANDLE_LENGTH = 0.01;
const TURN_BALANCE_RATIO_BASE = 0.8;
const TURN_BALANCE_RATIO_SCALE = 0.2;
const INTERIOR_HANDLE_MIN_PX = 3.5;
const INTERIOR_HANDLE_MIN_RATIO = 0.16;
const HANDLE_LENGTH_MAX_RATIO = 0.9;
const TURN_HANDLE_CURVATURE_DAMPING = 7.5;
const TURN_HANDLE_CURVATURE_MIN_SCALE = 0.58;
const TURN_HANDLE_BALANCE_BASE = 0.9;
const TURN_HANDLE_BALANCE_SCALE = 0.18;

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
  const dot = inDx * outDx + inDy * outDy;
  return Math.atan2(cross, dot);
}

function computeTurnAngle(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
): number {
  return Math.abs(computeSignedTurn(previous, point, next));
}

function resolveTurnHandleRatio(
  turnAngle: number,
  previousDistance: number,
  nextDistance: number
): number {
  const turnSeverity = clamp(turnAngle / Math.PI, 0, 1);
  const baseRatio =
    TURN_HANDLE_RATIO_MAX * (1 - turnSeverity) + TURN_HANDLE_RATIO_MIN * turnSeverity;
  const avgSegment = Math.max(MIN_HANDLE_LENGTH, (previousDistance + nextDistance) * 0.5);
  const curvatureDensity = turnAngle / avgSegment;
  const curvatureScale = clamp(
    1 / (1 + curvatureDensity * TURN_HANDLE_CURVATURE_DAMPING),
    TURN_HANDLE_CURVATURE_MIN_SCALE,
    1
  );
  const shortSegment = Math.max(MIN_HANDLE_LENGTH, Math.min(previousDistance, nextDistance));
  const longSegment = Math.max(shortSegment, Math.max(previousDistance, nextDistance));
  const balance = shortSegment / longSegment;
  const balanceScale = TURN_HANDLE_BALANCE_BASE + balance * TURN_HANDLE_BALANCE_SCALE;
  return clamp(
    baseRatio * curvatureScale * balanceScale,
    TURN_HANDLE_RATIO_MIN * 0.72,
    TURN_HANDLE_RATIO_MAX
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
  const longSegment = Math.max(shortSegment, Math.max(previousDistance, nextDistance));
  const balance = shortSegment / longSegment;
  const adjustedRatio = ratio * (TURN_BALANCE_RATIO_BASE + balance * TURN_BALANCE_RATIO_SCALE);
  const maxAllowedLength = Math.max(MIN_HANDLE_LENGTH, shortSegment * HANDLE_LENGTH_MAX_RATIO);
  const minVisibleLength = Math.min(
    maxAllowedLength,
    Math.max(MIN_HANDLE_LENGTH, INTERIOR_HANDLE_MIN_PX, shortSegment * INTERIOR_HANDLE_MIN_RATIO)
  );
  const handleLength = clamp(shortSegment * adjustedRatio, minVisibleLength, maxAllowedLength);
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

function buildAnchorHandles(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint,
  role: SplineAnchorRole,
  closed: boolean,
  isEndpoint: boolean
): { handleIn: SplineSourcePoint; handleOut: SplineSourcePoint; kind: SplineAnchorKind } {
  if (!closed && isEndpoint) {
    return {
      handleIn: { ...point },
      handleOut: { ...point },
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
  closed: boolean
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
      isEndpoint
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
  closed: boolean
): SplineAnchor[] {
  const blueprint = closed
    ? normalizeClosedBlueprint(points, roles)
    : normalizeOpenBlueprint(points, roles);
  return buildAnchorsFromBlueprint(blueprint.points, blueprint.roles, closed);
}

export function isTurnRoleFromGeometry(
  previous: SplineSourcePoint,
  point: SplineSourcePoint,
  next: SplineSourcePoint
): boolean {
  return computeTurnAngle(previous, point, next) >= TURN_ROLE_MIN_ANGLE * 1.05;
}
