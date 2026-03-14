import type {
  SplineAnchor,
  SplineFrameBounds,
  SplinePathModel,
  SplineTransformCorner,
} from './types';

interface Point2D {
  x: number;
  y: number;
}

const MIN_FRAME_SIZE = 1e-3;

function clampFinite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function cloneAnchor(anchor: SplineAnchor): SplineAnchor {
  return {
    ...anchor,
    handleIn: { ...anchor.handleIn },
    handleOut: { ...anchor.handleOut },
  };
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const inv = 1 - t;
  return inv * inv * inv * p0 + 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t * p3;
}

function appendQuadraticRoots(out: number[], a: number, b: number, c: number): void {
  if (Math.abs(a) <= 1e-8) {
    if (Math.abs(b) <= 1e-8) return;
    out.push(-c / b);
    return;
  }

  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) return;
  if (discriminant === 0) {
    out.push(-b / (2 * a));
    return;
  }

  const sqrt = Math.sqrt(discriminant);
  out.push((-b + sqrt) / (2 * a));
  out.push((-b - sqrt) / (2 * a));
}

function collectCubicExtrema(p0: number, p1: number, p2: number, p3: number, out: number[]): void {
  out.push(p0, p3);

  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = -p0 + p1;
  const roots: number[] = [];
  appendQuadraticRoots(roots, 3 * a, 2 * b, c);
  for (const root of roots) {
    if (root <= 0 || root >= 1) continue;
    out.push(cubicAt(p0, p1, p2, p3, root));
  }
}

function mapPointToFrame(point: Point2D, from: SplineFrameBounds, to: SplineFrameBounds): Point2D {
  const fromWidth = Math.max(MIN_FRAME_SIZE, from.width);
  const fromHeight = Math.max(MIN_FRAME_SIZE, from.height);
  const normalizedX = (point.x - from.x) / fromWidth;
  const normalizedY = (point.y - from.y) / fromHeight;
  return {
    x: to.x + normalizedX * to.width,
    y: to.y + normalizedY * to.height,
  };
}

export function cloneSplinePath(path: SplinePathModel): SplinePathModel {
  return {
    closed: path.closed,
    anchors: path.anchors.map((anchor) => cloneAnchor(anchor)),
  };
}

export function computeSplineGeometryBounds(
  path: SplinePathModel | null
): SplineFrameBounds | null {
  if (!path || path.anchors.length < 2) return null;

  const anchors = path.anchors;
  const segmentCount = path.closed ? anchors.length : anchors.length - 1;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < segmentCount; index += 1) {
    const start = anchors[index]!;
    const end = anchors[(index + 1) % anchors.length]!;
    const xs: number[] = [];
    const ys: number[] = [];
    collectCubicExtrema(start.x, start.handleOut.x, end.handleIn.x, end.x, xs);
    collectCubicExtrema(start.y, start.handleOut.y, end.handleIn.y, end.y, ys);

    minX = Math.min(minX, ...xs);
    minY = Math.min(minY, ...ys);
    maxX = Math.max(maxX, ...xs);
    maxY = Math.max(maxY, ...ys);
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return null;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
    inflateBy: 0,
  };
}

export function resolveSplineFrameBounds(
  path: SplinePathModel | null,
  brushSize: number
): SplineFrameBounds | null {
  const bounds = computeSplineGeometryBounds(path);
  if (!bounds) return null;
  const inflateBy = Math.max(0, clampFinite(brushSize, 0) * 0.5);
  return {
    x: bounds.x - inflateBy,
    y: bounds.y - inflateBy,
    width: bounds.width + inflateBy * 2,
    height: bounds.height + inflateBy * 2,
    inflateBy,
  };
}

export function transformSplinePathFromFrame(
  path: SplinePathModel,
  fromFrame: SplineFrameBounds,
  toFrame: SplineFrameBounds
): SplinePathModel {
  return {
    closed: path.closed,
    anchors: path.anchors.map((anchor) => {
      const nextAnchor = cloneAnchor(anchor);
      const point = mapPointToFrame(nextAnchor, fromFrame, toFrame);
      const handleIn = mapPointToFrame(nextAnchor.handleIn, fromFrame, toFrame);
      const handleOut = mapPointToFrame(nextAnchor.handleOut, fromFrame, toFrame);
      return {
        ...nextAnchor,
        x: point.x,
        y: point.y,
        handleIn,
        handleOut,
      };
    }),
  };
}

export function rotateSplinePath(
  path: SplinePathModel,
  center: Point2D,
  radians: number
): SplinePathModel {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const rotatePoint = (point: Point2D): Point2D => {
    const localX = point.x - center.x;
    const localY = point.y - center.y;
    return {
      x: center.x + localX * cos - localY * sin,
      y: center.y + localX * sin + localY * cos,
    };
  };

  return {
    closed: path.closed,
    anchors: path.anchors.map((anchor) => {
      const nextAnchor = cloneAnchor(anchor);
      const point = rotatePoint(nextAnchor);
      return {
        ...nextAnchor,
        x: point.x,
        y: point.y,
        handleIn: rotatePoint(nextAnchor.handleIn),
        handleOut: rotatePoint(nextAnchor.handleOut),
      };
    }),
  };
}

export function translateSplinePath(
  path: SplinePathModel,
  deltaX: number,
  deltaY: number
): SplinePathModel {
  return {
    closed: path.closed,
    anchors: path.anchors.map((anchor) => {
      const nextAnchor = cloneAnchor(anchor);
      return {
        ...nextAnchor,
        x: nextAnchor.x + deltaX,
        y: nextAnchor.y + deltaY,
        handleIn: {
          x: nextAnchor.handleIn.x + deltaX,
          y: nextAnchor.handleIn.y + deltaY,
        },
        handleOut: {
          x: nextAnchor.handleOut.x + deltaX,
          y: nextAnchor.handleOut.y + deltaY,
        },
      };
    }),
  };
}

export function getFrameCenter(frame: SplineFrameBounds): Point2D {
  return {
    x: frame.x + frame.width * 0.5,
    y: frame.y + frame.height * 0.5,
  };
}

export function resolveScaledFrameBounds(args: {
  frame: SplineFrameBounds;
  corner: SplineTransformCorner;
  nextPoint: Point2D;
  preserveAspect: boolean;
}): SplineFrameBounds {
  const { frame, corner, nextPoint, preserveAspect } = args;
  const aspect = Math.max(MIN_FRAME_SIZE, frame.width) / Math.max(MIN_FRAME_SIZE, frame.height);

  let oppositeX = frame.x;
  let oppositeY = frame.y;
  switch (corner) {
    case 'tl':
      oppositeX = frame.x + frame.width;
      oppositeY = frame.y + frame.height;
      break;
    case 'tr':
      oppositeX = frame.x;
      oppositeY = frame.y + frame.height;
      break;
    case 'br':
      oppositeX = frame.x;
      oppositeY = frame.y;
      break;
    case 'bl':
      oppositeX = frame.x + frame.width;
      oppositeY = frame.y;
      break;
  }

  let width = Math.max(MIN_FRAME_SIZE, Math.abs(nextPoint.x - oppositeX));
  let height = Math.max(MIN_FRAME_SIZE, Math.abs(nextPoint.y - oppositeY));

  if (preserveAspect) {
    if (width / height > aspect) {
      height = width / aspect;
    } else {
      width = height * aspect;
    }
  }

  const draggedLeft = corner === 'tl' || corner === 'bl';
  const draggedTop = corner === 'tl' || corner === 'tr';

  return {
    x: draggedLeft ? oppositeX - width : oppositeX,
    y: draggedTop ? oppositeY - height : oppositeY,
    width,
    height,
    inflateBy: frame.inflateBy,
  };
}
