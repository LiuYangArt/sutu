import type { BrushRenderConfig } from '../useBrushRenderer';
import { sampleSplinePressureCurve } from './splinePressureCurve';
import type {
  SplineAnchor,
  SplinePathModel,
  SplinePressureCurve,
  SyntheticStrokePoint,
} from './types';

interface SampleSplineStrokeOptions {
  path: SplinePathModel;
  pressureCurve: SplinePressureCurve;
  brushSnapshot: Pick<BrushRenderConfig, 'size' | 'spacing'>;
  maxSamples?: number;
}

interface ArcLengthLutEntry {
  segmentIndex: number;
  t: number;
  s: number;
}

interface CubicSegment {
  start: SplineAnchor;
  end: SplineAnchor;
}

const DEFAULT_MAX_SAMPLES = 6000;
const MIN_SPACING_PX = 0.35;
const SEGMENT_LUT_SUBDIVISIONS = 28;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const inv = 1 - t;
  return inv * inv * inv * p0 + 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t * p3;
}

function evaluateCubicSegment(segment: CubicSegment, t: number): { x: number; y: number } {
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
  const anchors = path.anchors;
  if (anchors.length < 2) return [];

  const segments: CubicSegment[] = [];
  for (let i = 0; i < anchors.length - 1; i += 1) {
    segments.push({
      start: anchors[i]!,
      end: anchors[i + 1]!,
    });
  }
  if (path.closed) {
    segments.push({
      start: anchors[anchors.length - 1]!,
      end: anchors[0]!,
    });
  }
  return segments;
}

function buildArcLengthLut(segments: CubicSegment[]): {
  lut: ArcLengthLutEntry[];
  totalLength: number;
} {
  if (segments.length === 0) {
    return {
      lut: [
        {
          segmentIndex: 0,
          t: 0,
          s: 0,
        },
      ],
      totalLength: 0,
    };
  }

  const lut: Array<Omit<ArcLengthLutEntry, 's'> & { distance: number }> = [];
  let totalLength = 0;
  let previousPoint = evaluateCubicSegment(segments[0]!, 0);
  lut.push({
    segmentIndex: 0,
    t: 0,
    distance: 0,
  });

  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex]!;
    for (let step = 1; step <= SEGMENT_LUT_SUBDIVISIONS; step += 1) {
      const t = step / SEGMENT_LUT_SUBDIVISIONS;
      const point = evaluateCubicSegment(segment, t);
      totalLength += Math.hypot(point.x - previousPoint.x, point.y - previousPoint.y);
      lut.push({
        segmentIndex,
        t,
        distance: totalLength,
      });
      previousPoint = point;
    }
  }

  if (totalLength <= 1e-6) {
    return {
      lut: lut.map((entry) => ({
        segmentIndex: entry.segmentIndex,
        t: entry.t,
        s: 0,
      })),
      totalLength: 0,
    };
  }

  return {
    lut: lut.map((entry) => ({
      segmentIndex: entry.segmentIndex,
      t: entry.t,
      s: entry.distance / totalLength,
    })),
    totalLength,
  };
}

function resolveArcLengthSample(
  lut: ArcLengthLutEntry[],
  targetS: number
): { segmentIndex: number; t: number } {
  if (lut.length <= 1) {
    return { segmentIndex: 0, t: 0 };
  }
  if (targetS <= lut[0]!.s) {
    return { segmentIndex: lut[0]!.segmentIndex, t: lut[0]!.t };
  }
  if (targetS >= lut[lut.length - 1]!.s) {
    const last = lut[lut.length - 1]!;
    return { segmentIndex: last.segmentIndex, t: last.t };
  }

  let low = 1;
  let high = lut.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lut[mid]!.s < targetS) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const right = lut[Math.max(1, low)]!;
  const left = lut[Math.max(0, low - 1)]!;
  if (left.segmentIndex !== right.segmentIndex) {
    if (Math.abs(targetS - left.s) <= Math.abs(right.s - targetS)) {
      return { segmentIndex: left.segmentIndex, t: left.t };
    }
    return { segmentIndex: right.segmentIndex, t: right.t };
  }

  const span = Math.max(1e-6, right.s - left.s);
  const mix = (targetS - left.s) / span;
  return {
    segmentIndex: left.segmentIndex,
    t: left.t + (right.t - left.t) * mix,
  };
}

function resolveTargetSampleCount(
  totalLength: number,
  path: SplinePathModel,
  brushSnapshot: Pick<BrushRenderConfig, 'size' | 'spacing'>,
  maxSamples: number
): number {
  if (path.anchors.length < 2) return 0;
  if (totalLength <= 1e-6) return path.closed ? 3 : 2;

  const size = Number.isFinite(brushSnapshot.size) ? Math.max(1, brushSnapshot.size) : 1;
  const spacingRatio = Number.isFinite(brushSnapshot.spacing)
    ? Math.max(0.01, brushSnapshot.spacing)
    : 0.1;
  const spacingPx = Math.max(MIN_SPACING_PX, size * spacingRatio);

  const rawCount = Math.ceil(totalLength / spacingPx);
  const minCount = path.closed ? 3 : 2;
  const base = path.closed ? rawCount : rawCount + 1;
  return clamp(base, minCount, Math.max(minCount, maxSamples));
}

export function sampleSplineStroke({
  path,
  pressureCurve,
  brushSnapshot,
  maxSamples = DEFAULT_MAX_SAMPLES,
}: SampleSplineStrokeOptions): SyntheticStrokePoint[] {
  const segments = buildSegments(path);
  if (segments.length === 0) {
    return [];
  }

  const { lut, totalLength } = buildArcLengthLut(segments);
  const sampleCount = resolveTargetSampleCount(totalLength, path, brushSnapshot, maxSamples);
  if (sampleCount <= 0) {
    return [];
  }

  const output: SyntheticStrokePoint[] = [];
  const denominator = path.closed ? sampleCount : Math.max(1, sampleCount - 1);
  for (let index = 0; index < sampleCount; index += 1) {
    const normalizedS = clamp(index / denominator, 0, 1);
    const position = resolveArcLengthSample(lut, normalizedS);
    const segment = segments[Math.min(segments.length - 1, position.segmentIndex)]!;
    const point = evaluateCubicSegment(segment, position.t);
    const pressureSample = sampleSplinePressureCurve(pressureCurve, normalizedS);

    output.push({
      x: point.x,
      y: point.y,
      pressure: clamp(pressureSample.pressure, 0, 1),
      tiltX: pressureSample.tiltX,
      tiltY: pressureSample.tiltY,
      rotation: pressureSample.rotation,
      timestampMs: normalizedS * 1000,
    });
  }

  return output;
}
