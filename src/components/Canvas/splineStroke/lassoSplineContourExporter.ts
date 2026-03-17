import type { SelectionPoint } from '@/stores/selection';
import type { SplineAnchor, SplinePathModel } from './types';

interface Vec2 {
  x: number;
  y: number;
}

interface CubicSegment {
  start: SplineAnchor;
  end: SplineAnchor;
}

interface ArcLengthLutEntry {
  t: number;
  s: number;
}

const MIN_SAMPLE_SPACING_PX = 3;
const DEFAULT_SAMPLE_SPACING_PX = 5;
const SEGMENT_SUBDIVISIONS = 28;
const HANDLE_COLLAPSE_EPSILON = 0.01;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const inverse = 1 - t;
  return (
    inverse * inverse * inverse * p0 +
    3 * inverse * inverse * t * p1 +
    3 * inverse * t * t * p2 +
    t * t * t * p3
  );
}

function evaluateSegment(segment: CubicSegment, t: number): Vec2 {
  const safeT = clamp(t, 0, 1);
  return {
    x: cubicAt(
      segment.start.x,
      segment.start.handleOut.x,
      segment.end.handleIn.x,
      segment.end.x,
      safeT
    ),
    y: cubicAt(
      segment.start.y,
      segment.start.handleOut.y,
      segment.end.handleIn.y,
      segment.end.y,
      safeT
    ),
  };
}

function buildSegments(path: SplinePathModel): CubicSegment[] {
  if (path.anchors.length < 2) {
    return [];
  }
  const segments: CubicSegment[] = [];
  for (let index = 0; index < path.anchors.length - 1; index += 1) {
    segments.push({
      start: path.anchors[index]!,
      end: path.anchors[index + 1]!,
    });
  }
  if (path.closed) {
    segments.push({
      start: path.anchors[path.anchors.length - 1]!,
      end: path.anchors[0]!,
    });
  }
  return segments;
}

function isCollapsedHandle(point: Vec2, anchor: Vec2): boolean {
  return Math.hypot(point.x - anchor.x, point.y - anchor.y) <= HANDLE_COLLAPSE_EPSILON;
}

function isStraightSegment(segment: CubicSegment): boolean {
  return (
    isCollapsedHandle(segment.start.handleOut, segment.start) &&
    isCollapsedHandle(segment.end.handleIn, segment.end)
  );
}

function buildArcLengthLut(segment: CubicSegment): {
  lut: ArcLengthLutEntry[];
  totalLength: number;
} {
  const lut: Array<Omit<ArcLengthLutEntry, 's'> & { distance: number }> = [{ t: 0, distance: 0 }];
  let totalLength = 0;
  let previous = evaluateSegment(segment, 0);

  for (let step = 1; step <= SEGMENT_SUBDIVISIONS; step += 1) {
    const point = evaluateSegment(segment, step / SEGMENT_SUBDIVISIONS);
    totalLength += Math.hypot(point.x - previous.x, point.y - previous.y);
    lut.push({
      t: step / SEGMENT_SUBDIVISIONS,
      distance: totalLength,
    });
    previous = point;
  }

  if (totalLength <= 1e-6) {
    return {
      lut: [
        { t: 0, s: 0 },
        { t: 1, s: 1 },
      ],
      totalLength: 0,
    };
  }

  return {
    lut: lut.map((entry) => ({
      t: entry.t,
      s: entry.distance / totalLength,
    })),
    totalLength,
  };
}

function resolveSampleT(lut: ArcLengthLutEntry[], normalizedS: number): number {
  if (lut.length <= 1) {
    return 0;
  }
  if (normalizedS <= lut[0]!.s) {
    return lut[0]!.t;
  }
  if (normalizedS >= lut[lut.length - 1]!.s) {
    return lut[lut.length - 1]!.t;
  }

  let low = 1;
  let high = lut.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lut[mid]!.s < normalizedS) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const right = lut[Math.max(1, low)]!;
  const left = lut[Math.max(0, low - 1)]!;
  const span = Math.max(1e-6, right.s - left.s);
  const mix = (normalizedS - left.s) / span;
  return left.t + (right.t - left.t) * mix;
}

function toSelectionPoint(anchor: SplineAnchor): SelectionPoint {
  return {
    x: anchor.x,
    y: anchor.y,
    type: anchor.kind === 'corner' ? 'polygonal' : 'freehand',
  };
}

export function exportSelectionPathFromSpline(
  path: SplinePathModel,
  spacingPx = DEFAULT_SAMPLE_SPACING_PX
): SelectionPoint[] {
  const segments = buildSegments(path);
  if (segments.length === 0) {
    return [];
  }

  const output: SelectionPoint[] = [toSelectionPoint(segments[0]!.start)];
  const safeSpacing = Math.max(MIN_SAMPLE_SPACING_PX, spacingPx);

  for (const segment of segments) {
    if (isStraightSegment(segment)) {
      output.push(toSelectionPoint(segment.end));
      continue;
    }

    const { lut, totalLength } = buildArcLengthLut(segment);
    const sampleCount = Math.max(4, Math.ceil(totalLength / safeSpacing));
    for (let index = 1; index < sampleCount; index += 1) {
      const point = evaluateSegment(segment, resolveSampleT(lut, index / sampleCount));
      output.push({
        x: point.x,
        y: point.y,
        type: 'freehand',
      });
    }
    output.push(toSelectionPoint(segment.end));
  }

  if (path.closed && output.length > 0) {
    output.push({ ...output[0]! });
  }
  return output;
}
