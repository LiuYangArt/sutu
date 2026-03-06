import type { RawInputSample } from '../core/types';
import type { CubicBezierControls } from './types';

const EPSILON = 1e-6;
const MAX_SANE_POINT = 1e6;
const DEFAULT_CURVE_STEP_PX = 6;
const MIN_SEGMENTS = 2;
const MAX_SEGMENTS = 48;

interface Vec2 {
  x: number;
  y: number;
}

function add(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x + b.x, y: a.y + b.y };
}

function subtract(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, y: a.y - b.y };
}

function scale(a: Vec2, factor: number): Vec2 {
  return { x: a.x * factor, y: a.y * factor };
}

function length(a: Vec2): number {
  return Math.hypot(a.x, a.y);
}

function lerp(a: Vec2, b: Vec2, t: number): Vec2 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function pointOf(sample: RawInputSample): Vec2 {
  return { x: sample.x_px, y: sample.y_px };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function resolveTimeUs(sample: RawInputSample): number {
  const deviceTimeUs = Number.isFinite(sample.device_time_us) ? sample.device_time_us : 0;
  const hostTimeUs = Number.isFinite(sample.host_time_us) ? sample.host_time_us : 0;
  return Math.max(deviceTimeUs, hostTimeUs);
}

function computeTangent(from: RawInputSample, to: RawInputSample): Vec2 {
  const durationMs = Math.max(1, (resolveTimeUs(to) - resolveTimeUs(from)) / 1000);
  return {
    x: (to.x_px - from.x_px) / durationMs,
    y: (to.y_px - from.y_px) / durationMs,
  };
}

function isZeroVector(vector: Vec2): boolean {
  return Math.abs(vector.x) <= EPSILON && Math.abs(vector.y) <= EPSILON;
}

function cross(a: Vec2, b: Vec2): number {
  return a.x * b.y - a.y * b.x;
}

function lineIntersection(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2, bounded: boolean): Vec2 | null {
  const r = subtract(a2, a1);
  const s = subtract(b2, b1);
  const denom = cross(r, s);
  if (Math.abs(denom) <= EPSILON) {
    return null;
  }

  const delta = subtract(b1, a1);
  const t = cross(delta, s) / denom;
  const u = cross(delta, r) / denom;
  if (bounded) {
    const inRangeT = t >= -EPSILON && t <= 1 + EPSILON;
    const inRangeU = u >= -EPSILON && u <= 1 + EPSILON;
    if (!inRangeT || !inRangeU) {
      return null;
    }
  }

  return {
    x: a1.x + r.x * t,
    y: a1.y + r.y * t,
  };
}

export function buildBasicBezierControls(
  startSample: RawInputSample,
  endSample: RawInputSample,
  startTangent: Vec2,
  endTangent: Vec2
): CubicBezierControls | null {
  if (isZeroVector(startTangent) || isZeroVector(endTangent)) {
    return null;
  }

  const start = pointOf(startSample);
  const end = pointOf(endSample);
  const controlDirection1 = add(start, startTangent);
  const controlDirection2 = subtract(end, endTangent);

  let controlTarget1: Vec2;
  let controlTarget2: Vec2;

  const boundedIntersection = lineIntersection(
    controlDirection1,
    controlDirection2,
    start,
    end,
    true
  );

  if (boundedIntersection) {
    const chordLength = length(subtract(end, start)) / 2;
    const dir1Length = length(subtract(controlDirection1, start));
    const dir2Length = length(subtract(controlDirection2, end));
    const unit1 =
      dir1Length <= EPSILON
        ? { x: 0, y: 0 }
        : scale(subtract(controlDirection1, start), 1 / dir1Length);
    const unit2 =
      dir2Length <= EPSILON
        ? { x: 0, y: 0 }
        : scale(subtract(controlDirection2, end), 1 / dir2Length);
    controlTarget1 = add(start, scale(unit1, chordLength));
    controlTarget2 = add(end, scale(unit2, chordLength));
  } else {
    const infiniteIntersection = lineIntersection(
      start,
      controlDirection1,
      end,
      controlDirection2,
      false
    );
    const safeIntersection =
      !infiniteIntersection ||
      Math.abs(infiniteIntersection.x) + Math.abs(infiniteIntersection.y) > MAX_SANE_POINT
        ? lerp(start, end, 0.5)
        : infiniteIntersection;
    controlTarget1 = safeIntersection;
    controlTarget2 = safeIntersection;
  }

  let coeff = 0.8;
  let velocity1 = length(startTangent);
  let velocity2 = length(endTangent);
  if (velocity1 <= EPSILON || velocity2 <= EPSILON) {
    velocity1 = 1e-6;
    velocity2 = 1e-6;
  }

  let similarity = Math.min(velocity1 / velocity2, velocity2 / velocity1);
  similarity = Math.max(similarity, 0.5);
  coeff *= 1 - Math.max(0, similarity - 0.8);

  let control1: Vec2;
  let control2: Vec2;
  if (velocity1 > velocity2) {
    control1 = lerp(start, controlTarget1, coeff);
    coeff *= similarity;
    control2 = lerp(end, controlTarget2, coeff);
  } else {
    control2 = lerp(end, controlTarget2, coeff);
    coeff *= similarity;
    control1 = lerp(start, controlTarget1, coeff);
  }

  return {
    control1,
    control2,
  };
}

function cubicBezierPoint(start: Vec2, control1: Vec2, control2: Vec2, end: Vec2, t: number): Vec2 {
  const oneMinusT = 1 - t;
  const oneMinusTSq = oneMinusT * oneMinusT;
  const tSq = t * t;
  return {
    x:
      oneMinusT * oneMinusTSq * start.x +
      3 * oneMinusTSq * t * control1.x +
      3 * oneMinusT * tSq * control2.x +
      t * tSq * end.x,
    y:
      oneMinusT * oneMinusTSq * start.y +
      3 * oneMinusTSq * t * control1.y +
      3 * oneMinusT * tSq * control2.y +
      t * tSq * end.y,
  };
}

function estimateSegmentCount(
  start: Vec2,
  control1: Vec2,
  control2: Vec2,
  end: Vec2,
  curveStepPx: number
): number {
  const upperBoundLength =
    length(subtract(control1, start)) +
    length(subtract(control2, control1)) +
    length(subtract(end, control2));
  const step = Math.max(1, Number.isFinite(curveStepPx) ? curveStepPx : DEFAULT_CURVE_STEP_PX);
  return Math.max(MIN_SEGMENTS, Math.min(MAX_SEGMENTS, Math.ceil(upperBoundLength / step)));
}

function interpolateSample(
  startSample: RawInputSample,
  endSample: RawInputSample,
  tRaw: number
): RawInputSample {
  const t = clamp01(tRaw);
  const isTerminal = t >= 1 - EPSILON;
  return {
    x_px: startSample.x_px + (endSample.x_px - startSample.x_px) * t,
    y_px: startSample.y_px + (endSample.y_px - startSample.y_px) * t,
    pressure_01: clamp01(
      startSample.pressure_01 + (endSample.pressure_01 - startSample.pressure_01) * t
    ),
    tilt_x_deg: startSample.tilt_x_deg + (endSample.tilt_x_deg - startSample.tilt_x_deg) * t,
    tilt_y_deg: startSample.tilt_y_deg + (endSample.tilt_y_deg - startSample.tilt_y_deg) * t,
    rotation_deg:
      startSample.rotation_deg + (endSample.rotation_deg - startSample.rotation_deg) * t,
    device_time_us: Math.round(
      startSample.device_time_us + (endSample.device_time_us - startSample.device_time_us) * t
    ),
    host_time_us: Math.round(
      startSample.host_time_us + (endSample.host_time_us - startSample.host_time_us) * t
    ),
    source: endSample.source,
    phase: isTerminal ? endSample.phase : 'move',
    seq: isTerminal ? endSample.seq : undefined,
  };
}

export function resampleBasicBezierSegment(params: {
  startSample: RawInputSample;
  endSample: RawInputSample;
  startTangent: Vec2;
  endTangent: Vec2;
  curveStepPx?: number;
}): RawInputSample[] {
  const { startSample, endSample, startTangent, endTangent, curveStepPx } = params;
  const controls = buildBasicBezierControls(startSample, endSample, startTangent, endTangent);
  if (!controls) {
    return [{ ...endSample }];
  }

  const start = pointOf(startSample);
  const end = pointOf(endSample);
  const steps = estimateSegmentCount(
    start,
    controls.control1,
    controls.control2,
    end,
    curveStepPx ?? DEFAULT_CURVE_STEP_PX
  );

  const samples: RawInputSample[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const curvePoint = cubicBezierPoint(start, controls.control1, controls.control2, end, t);
    const sample = interpolateSample(startSample, endSample, t);
    sample.x_px = curvePoint.x;
    sample.y_px = curvePoint.y;
    samples.push(sample);
  }

  return samples;
}

export function computeBasicTangent(from: RawInputSample, to: RawInputSample): Vec2 {
  return computeTangent(from, to);
}

export function isZeroBasicTangent(tangent: Vec2 | null): boolean {
  return !tangent || isZeroVector(tangent);
}
