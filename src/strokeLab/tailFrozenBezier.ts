import {
  computeBasicTangent,
  isZeroBasicTangent,
  resampleBasicBezierSegment,
} from '@/engine/kritaParityInput/toolSmoothing/basicSmoothing';
import type { RawInputSample } from '@/engine/kritaParityInput/core/types';

export interface StrokeLabPoint {
  x: number;
  y: number;
  pressure: number;
}

export interface CubicBezierSegment {
  p0: StrokeLabPoint;
  p1: StrokeLabPoint;
  p2: StrokeLabPoint;
  p3: StrokeLabPoint;
  startSampleIndex: number;
  endSampleIndex: number;
}

export interface TailFrozenBezierSettings {
  mutableRadiusPx: number;
  fitErrorPx: number;
  maxTailSamples: number;
  basicSmoothingEnabled: boolean;
  basicSmoothingStepPx: number;
  tailStability: number;
}

export interface TailFrozenBezierUpdate {
  committedSegments: CubicBezierSegment[];
  frozenSegments: CubicBezierSegment[];
  tailSegments: CubicBezierSegment[];
  frozenSamples: StrokeLabPoint[];
  tailSamples: StrokeLabPoint[];
}

export interface IndexedPoint extends StrokeLabPoint {
  sampleIndex: number;
}

interface Vector2 {
  x: number;
  y: number;
}

type BasicTangent = ReturnType<typeof computeBasicTangent>;

const MIN_TANGENT_LENGTH = 0.000001;

export class TailFrozenBezierSession {
  private rawSamples: IndexedPoint[] = [];
  private frozenSegments: CubicBezierSegment[] = [];
  private tailSegments: CubicBezierSegment[] = [];
  private committedRawEndIndex = 0;
  private nextSampleIndex = 0;

  reset(): void {
    this.rawSamples = [];
    this.frozenSegments = [];
    this.tailSegments = [];
    this.committedRawEndIndex = 0;
    this.nextSampleIndex = 0;
  }

  append(points: StrokeLabPoint[], settings: TailFrozenBezierSettings): TailFrozenBezierUpdate {
    for (const point of points) {
      this.rawSamples.push({ ...point, sampleIndex: this.nextSampleIndex });
      this.nextSampleIndex += 1;
    }
    return this.refit(settings, false);
  }

  finalize(settings: TailFrozenBezierSettings): TailFrozenBezierUpdate {
    return this.refit(settings, true);
  }

  rawPointCount(): number {
    return this.rawSamples.length;
  }

  private refit(settings: TailFrozenBezierSettings, finalize: boolean): TailFrozenBezierUpdate {
    if (this.rawSamples.length === 0) {
      return this.buildUpdate([]);
    }

    const lastRawSample = this.rawSamples[this.rawSamples.length - 1];
    if (!lastRawSample) return this.buildUpdate([]);
    const anchorIndex = finalize ? lastRawSample.sampleIndex : this.mutableAnchorIndex(settings);
    const committedSegments = this.freezeSegments(anchorIndex);

    if (finalize) {
      committedSegments.push(...this.tailSegments);
      this.frozenSegments.push(...this.tailSegments);
      this.tailSegments = [];
      this.committedRawEndIndex = lastRawSample.sampleIndex;
      const update = this.buildUpdate(committedSegments);
      this.reset();
      return update;
    }

    this.tailSegments = stabilizeTailSegments(
      this.fitTail(settings),
      this.tailSegments,
      settings.tailStability
    );
    return this.buildUpdate(committedSegments);
  }

  private buildUpdate(committedSegments: CubicBezierSegment[]): TailFrozenBezierUpdate {
    return {
      committedSegments,
      frozenSegments: [...this.frozenSegments],
      tailSegments: [...this.tailSegments],
      frozenSamples: sampleSegments(
        committedSegments,
        this.frozenSegments.length === committedSegments.length
      ),
      tailSamples: sampleSegments(this.tailSegments, true),
    };
  }

  private mutableAnchorIndex(settings: TailFrozenBezierSettings): number {
    if (this.rawSamples.length <= 1) return 0;

    const radius = Math.max(1, settings.mutableRadiusPx);
    let distance = 0;
    let index = this.rawSamples.length - 1;
    while (index > 0 && this.rawSamples[index]!.sampleIndex > this.committedRawEndIndex) {
      distance += distanceBetween(this.rawSamples[index]!, this.rawSamples[index - 1]!);
      if (distance >= radius) break;
      index -= 1;
    }

    const sampleBoundedIndex = Math.max(this.rawSamples.length - settings.maxTailSamples, 0);
    const sampleBoundedRawIndex = this.rawSamples[sampleBoundedIndex]?.sampleIndex ?? 0;
    const radiusBoundedRawIndex = Math.max(
      this.rawSamples[index]!.sampleIndex,
      sampleBoundedRawIndex,
      this.committedRawEndIndex
    );
    const minTailCount = settings.basicSmoothingEnabled ? Math.min(8, this.rawSamples.length) : 2;
    const minTailIndex = Math.max(this.rawSamples.length - minTailCount, 0);
    const minTailRawIndex = this.rawSamples[minTailIndex]?.sampleIndex ?? radiusBoundedRawIndex;
    return Math.max(Math.min(radiusBoundedRawIndex, minTailRawIndex), this.committedRawEndIndex);
  }

  private freezeSegments(anchorIndex: number): CubicBezierSegment[] {
    const committed: CubicBezierSegment[] = [];
    while (this.tailSegments.length > 0 && this.tailSegments[0]!.endSampleIndex <= anchorIndex) {
      const segment = this.tailSegments.shift();
      if (!segment) continue;
      committed.push(segment);
      this.frozenSegments.push(segment);
      this.committedRawEndIndex = Math.max(this.committedRawEndIndex, segment.endSampleIndex);
    }
    return committed;
  }

  private fitTail(settings: TailFrozenBezierSettings): CubicBezierSegment[] {
    const lastFrozenSegment = this.frozenSegments[this.frozenSegments.length - 1];
    const rawTail = this.rawSamples.filter(
      (point) => point.sampleIndex > this.committedRawEndIndex
    );
    const points = lastFrozenSegment
      ? [{ ...lastFrozenSegment.p3, sampleIndex: lastFrozenSegment.endSampleIndex }, ...rawTail]
      : this.rawSamples.filter((point) => point.sampleIndex >= this.committedRawEndIndex);
    if (points.length < 2) return [];
    return fitCurve(prepareFitPoints(points, settings), settings.fitErrorPx);
  }
}

export function prepareFitPoints(
  points: IndexedPoint[],
  settings: TailFrozenBezierSettings
): IndexedPoint[] {
  return settings.basicSmoothingEnabled
    ? applyDesktopBasicSmoothing(points, settings.basicSmoothingStepPx)
    : points;
}

export function sampleSegments(
  segments: CubicBezierSegment[],
  includeFirstPoint: boolean
): StrokeLabPoint[] {
  const output: StrokeLabPoint[] = [];
  const spacing = 2.2;

  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex];
    if (!segment) continue;
    const steps = Math.max(1, Math.ceil(approximateLength(segment) / spacing));
    const firstStep = includeFirstPoint && segmentIndex === 0 ? 0 : 1;
    for (let step = firstStep; step <= steps; step += 1) {
      output.push(evaluateBezier(segment, step / steps));
    }
  }

  return output;
}

export function fitCurve(points: IndexedPoint[], errorPx: number): CubicBezierSegment[] {
  if (points.length < 2) return [];
  const leftTangent = normalizeOrFallback(subtract(points[1]!, points[0]!), { x: 1, y: 0 });
  const rightTangent = normalizeOrFallback(
    subtract(points[points.length - 2]!, points[points.length - 1]!),
    {
      x: -leftTangent.x,
      y: -leftTangent.y,
    }
  );
  return fitCubic(points, leftTangent, rightTangent, errorPx * errorPx);
}

export function evaluateBezier(segment: CubicBezierSegment, t: number): StrokeLabPoint {
  const oneMinusT = 1 - t;
  const b0 = oneMinusT * oneMinusT * oneMinusT;
  const b1 = 3 * t * oneMinusT * oneMinusT;
  const b2 = 3 * t * t * oneMinusT;
  const b3 = t * t * t;
  return {
    x: segment.p0.x * b0 + segment.p1.x * b1 + segment.p2.x * b2 + segment.p3.x * b3,
    y: segment.p0.y * b0 + segment.p1.y * b1 + segment.p2.y * b2 + segment.p3.y * b3,
    pressure:
      segment.p0.pressure * b0 +
      segment.p1.pressure * b1 +
      segment.p2.pressure * b2 +
      segment.p3.pressure * b3,
  };
}

function fitCubic(
  points: IndexedPoint[],
  leftTangent: Vector2,
  rightTangent: Vector2,
  errorSquared: number
): CubicBezierSegment[] {
  if (points.length === 2) {
    return [lineSegment(points[0]!, points[1]!, leftTangent, rightTangent)];
  }

  const parameters = chordLengthParameters(points);
  const bezier = generateBezier(points, parameters, leftTangent, rightTangent);
  const error = maxError(points, bezier, parameters);
  if (error.distanceSquared <= errorSquared) {
    return [bezier];
  }

  const splitIndex = Math.min(Math.max(error.index, 1), points.length - 2);
  const centerTangent = normalizeOrFallback(
    subtract(points[splitIndex - 1]!, points[splitIndex + 1]!),
    leftTangent
  );
  return [
    ...fitCubic(points.slice(0, splitIndex + 1), leftTangent, centerTangent, errorSquared),
    ...fitCubic(points.slice(splitIndex), negate(centerTangent), rightTangent, errorSquared),
  ];
}

function generateBezier(
  points: IndexedPoint[],
  parameters: number[],
  leftTangent: Vector2,
  rightTangent: Vector2
): CubicBezierSegment {
  const first = points[0]!;
  const last = points[points.length - 1]!;
  let c00 = 0;
  let c01 = 0;
  let c11 = 0;
  let x0 = 0;
  let x1 = 0;

  for (let index = 0; index < points.length; index += 1) {
    const u = parameters[index] ?? 0;
    const oneMinusU = 1 - u;
    const b0 = oneMinusU * oneMinusU * oneMinusU;
    const b1 = 3 * u * oneMinusU * oneMinusU;
    const b2 = 3 * u * u * oneMinusU;
    const b3 = u * u * u;
    const a0 = scale(leftTangent, b1);
    const a1 = scale(rightTangent, b2);
    const tmp = subtract(points[index]!, add(scale(first, b0 + b1), scale(last, b2 + b3)));
    c00 += dot(a0, a0);
    c01 += dot(a0, a1);
    c11 += dot(a1, a1);
    x0 += dot(a0, tmp);
    x1 += dot(a1, tmp);
  }

  const determinant = c00 * c11 - c01 * c01;
  const fallbackAlpha = Math.max(distanceBetween(first, last) / 3, 0.001);
  let alpha0 = fallbackAlpha;
  let alpha1 = fallbackAlpha;
  if (Math.abs(determinant) > 0.000001) {
    alpha0 = (x0 * c11 - x1 * c01) / determinant;
    alpha1 = (c00 * x1 - c01 * x0) / determinant;
  }

  if (!Number.isFinite(alpha0) || alpha0 <= 0.001) alpha0 = fallbackAlpha;
  if (!Number.isFinite(alpha1) || alpha1 <= 0.001) alpha1 = fallbackAlpha;

  return {
    p0: first,
    p1: { ...add(first, scale(leftTangent, alpha0)), pressure: first.pressure },
    p2: { ...add(last, scale(rightTangent, alpha1)), pressure: last.pressure },
    p3: last,
    startSampleIndex: first.sampleIndex,
    endSampleIndex: last.sampleIndex,
  };
}

function lineSegment(
  first: IndexedPoint,
  last: IndexedPoint,
  leftTangent: Vector2,
  rightTangent: Vector2
): CubicBezierSegment {
  const alpha = distanceBetween(first, last) / 3;
  return {
    p0: first,
    p1: { ...add(first, scale(leftTangent, alpha)), pressure: first.pressure },
    p2: { ...add(last, scale(rightTangent, alpha)), pressure: last.pressure },
    p3: last,
    startSampleIndex: first.sampleIndex,
    endSampleIndex: last.sampleIndex,
  };
}

function chordLengthParameters(points: StrokeLabPoint[]): number[] {
  const parameters = Array<number>(points.length).fill(0);
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distanceBetween(points[index]!, points[index - 1]!);
    parameters[index] = total;
  }
  return total === 0 ? parameters : parameters.map((parameter) => parameter / total);
}

function maxError(
  points: IndexedPoint[],
  bezier: CubicBezierSegment,
  parameters: number[]
): { distanceSquared: number; index: number } {
  let distanceSquared = 0;
  let maxIndex = Math.floor(points.length / 2);
  for (let index = 1; index < points.length - 1; index += 1) {
    const point = evaluateBezier(bezier, parameters[index] ?? 0);
    const currentDistanceSquared = squaredDistance(point, points[index]!);
    if (currentDistanceSquared > distanceSquared) {
      distanceSquared = currentDistanceSquared;
      maxIndex = index;
    }
  }
  return { distanceSquared, index: maxIndex };
}

function approximateLength(segment: CubicBezierSegment): number {
  let length = 0;
  let previous = segment.p0;
  for (let step = 1; step <= 12; step += 1) {
    const point = evaluateBezier(segment, step / 12);
    length += distanceBetween(previous, point);
    previous = point;
  }
  return length;
}

function applyDesktopBasicSmoothing(points: IndexedPoint[], stepPx: number): IndexedPoint[] {
  const curveStepPx = Math.max(1, stepPx);
  const output: IndexedPoint[] = [];
  let olderSample: RawInputSample | null = null;
  let previousSample: RawInputSample | null = null;
  let previousTangent: BasicTangent | null = null;
  let haveTangent = false;

  const emitPendingSegment = (
    startSample: RawInputSample,
    endSample: RawInputSample,
    startTangent: BasicTangent | null,
    endTangent: BasicTangent | null
  ): RawInputSample[] => {
    if (!startTangent || !endTangent) return [{ ...endSample }];
    if (isZeroBasicTangent(startTangent) || isZeroBasicTangent(endTangent)) {
      return [{ ...endSample }];
    }
    return resampleBasicBezierSegment({
      startSample,
      endSample,
      startTangent,
      endTangent,
      curveStepPx,
    });
  };

  const finishPendingSegment = (): RawInputSample[] => {
    let result: RawInputSample[];
    if (!haveTangent || !olderSample || !previousSample) {
      result = previousSample?.phase === 'up' ? [{ ...previousSample }] : [];
    } else {
      const finalTangent = computeBasicTangent(olderSample, previousSample);
      result = emitPendingSegment(olderSample, previousSample, previousTangent, finalTangent);
    }
    olderSample = null;
    previousSample = null;
    previousTangent = null;
    haveTangent = false;
    return result;
  };

  points.forEach((point, index) => {
    const phase = index === 0 ? 'down' : index === points.length - 1 ? 'up' : 'move';
    const nextSample = toRawInputSample(point, phase);
    if (!previousSample) {
      previousSample = nextSample;
      output.push(fromRawInputSample(nextSample));
      return;
    }

    if (!haveTangent) {
      haveTangent = true;
      previousTangent = computeBasicTangent(previousSample, nextSample);
      olderSample = previousSample;
      previousSample = nextSample;
      if (phase === 'up') {
        output.push(...finishPendingSegment().map(fromRawInputSample));
      }
      return;
    }

    const older = olderSample ?? previousSample;
    const nextTangent = computeBasicTangent(older, nextSample);
    output.push(
      ...emitPendingSegment(older, previousSample, previousTangent, nextTangent).map(
        fromRawInputSample
      )
    );
    previousTangent = nextTangent;
    olderSample = previousSample;
    previousSample = nextSample;

    if (phase === 'up') {
      output.push(...finishPendingSegment().map(fromRawInputSample));
    }
  });
  output.push(...finishPendingSegment().map(fromRawInputSample));
  const deduped = dedupeAdjacentPoints(output);
  const last = points[points.length - 1]!;
  if (deduped.length === 0 || distanceBetween(deduped[deduped.length - 1]!, last) > 0.001) {
    deduped.push(last);
  } else {
    deduped[deduped.length - 1] = last;
  }
  return deduped.length >= 2 ? deduped : points;
}

function toRawInputSample(point: IndexedPoint, phase: RawInputSample['phase']): RawInputSample {
  const timeUs = Math.round(point.sampleIndex * 16_000);
  return {
    x_px: point.x,
    y_px: point.y,
    pressure_01: point.pressure,
    tilt_x_deg: 0,
    tilt_y_deg: 0,
    rotation_deg: 0,
    device_time_us: timeUs,
    host_time_us: timeUs,
    source: 'pointerevent',
    phase,
    seq: Math.round(point.sampleIndex),
  };
}

function fromRawInputSample(sample: RawInputSample): IndexedPoint {
  return {
    x: sample.x_px,
    y: sample.y_px,
    pressure: sample.pressure_01,
    sampleIndex: sample.device_time_us / 16_000,
  };
}

function dedupeAdjacentPoints(points: IndexedPoint[]): IndexedPoint[] {
  const output: IndexedPoint[] = [];
  for (const point of points) {
    const previous = output[output.length - 1];
    if (previous && distanceBetween(previous, point) <= 0.001) continue;
    output.push(point);
  }
  return output;
}

function stabilizeTailSegments(
  currentSegments: CubicBezierSegment[],
  previousSegments: CubicBezierSegment[],
  stabilityAmount: number
): CubicBezierSegment[] {
  const stability = clamp(stabilityAmount, 0, 1);
  if (stability <= 0 || previousSegments.length === 0) return currentSegments;

  return currentSegments.map((segment) => {
    const previous = previousSegments.find(
      (candidate) =>
        Math.abs(candidate.startSampleIndex - segment.startSampleIndex) < 0.001 &&
        Math.abs(candidate.endSampleIndex - segment.endSampleIndex) < 0.001
    );
    if (!previous) return segment;

    return {
      ...segment,
      p1: blendPoint(segment.p1, previous.p1, stability),
      p2: blendPoint(segment.p2, previous.p2, stability),
    };
  });
}

function blendPoint(
  current: StrokeLabPoint,
  previous: StrokeLabPoint,
  previousWeight: number
): StrokeLabPoint {
  const currentWeight = 1 - previousWeight;
  return {
    x: previous.x * previousWeight + current.x * currentWeight,
    y: previous.y * previousWeight + current.y * currentWeight,
    pressure: previous.pressure * previousWeight + current.pressure * currentWeight,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeOrFallback(vector: Vector2, fallback: Vector2): Vector2 {
  const length = Math.hypot(vector.x, vector.y);
  if (length <= MIN_TANGENT_LENGTH) return fallback;
  return { x: vector.x / length, y: vector.y / length };
}

function subtract(a: Vector2, b: Vector2): Vector2 {
  return { x: a.x - b.x, y: a.y - b.y };
}

function add(a: Vector2, b: Vector2): Vector2 {
  return { x: a.x + b.x, y: a.y + b.y };
}

function scale(vector: Vector2, amount: number): Vector2 {
  return { x: vector.x * amount, y: vector.y * amount };
}

function negate(vector: Vector2): Vector2 {
  return { x: -vector.x, y: -vector.y };
}

function dot(a: Vector2, b: Vector2): number {
  return a.x * b.x + a.y * b.y;
}

function distanceBetween(a: Vector2, b: Vector2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function squaredDistance(a: Vector2, b: Vector2): number {
  const x = a.x - b.x;
  const y = a.y - b.y;
  return x * x + y * y;
}
