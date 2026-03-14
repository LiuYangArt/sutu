import type { SplinePressureCurve, SplinePressureSample, StrokeCapturePoint } from './types';

interface SplinePressureCurveOptions {
  smoothingRadius?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function movingAverage(values: number[], radius: number): number[] {
  if (radius <= 0 || values.length <= 2) {
    return values.slice();
  }

  const out: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    let sum = 0;
    let count = 0;
    const start = Math.max(0, i - radius);
    const end = Math.min(values.length - 1, i + radius);
    for (let cursor = start; cursor <= end; cursor += 1) {
      sum += values[cursor]!;
      count += 1;
    }
    out.push(count > 0 ? sum / count : values[i]!);
  }
  return out;
}

function buildNormalizedArcLength(points: StrokeCapturePoint[]): number[] {
  if (points.length === 0) return [];
  if (points.length === 1) return [0];

  const lengths: number[] = [0];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const current = points[i]!;
    lengths.push(lengths[i - 1]! + Math.hypot(current.x - prev.x, current.y - prev.y));
  }

  const total = lengths[lengths.length - 1]!;
  if (total <= 1e-6) {
    return points.map((_, index) => (points.length <= 1 ? 0 : index / (points.length - 1)));
  }
  return lengths.map((value) => value / total);
}

function interpolateSample(
  a: SplinePressureSample,
  b: SplinePressureSample,
  t: number
): SplinePressureSample {
  const mix = Math.max(0, Math.min(1, t));
  return {
    s: a.s + (b.s - a.s) * mix,
    pressure: a.pressure + (b.pressure - a.pressure) * mix,
    tiltX: a.tiltX + (b.tiltX - a.tiltX) * mix,
    tiltY: a.tiltY + (b.tiltY - a.tiltY) * mix,
    rotation: a.rotation + (b.rotation - a.rotation) * mix,
  };
}

export function buildSplinePressureCurve(
  points: StrokeCapturePoint[],
  { smoothingRadius = 1 }: SplinePressureCurveOptions = {}
): SplinePressureCurve {
  if (points.length === 0) {
    return {
      samples: [
        {
          s: 0,
          pressure: 0.5,
          tiltX: 0,
          tiltY: 0,
          rotation: 0,
        },
      ],
    };
  }

  const normalizedArcLength = buildNormalizedArcLength(points);
  const pressures = movingAverage(
    points.map((point) => clamp01(point.pressure)),
    Math.max(0, smoothingRadius)
  );
  const tiltsX = movingAverage(
    points.map((point) => (Number.isFinite(point.tiltX) ? point.tiltX : 0)),
    Math.max(0, smoothingRadius)
  );
  const tiltsY = movingAverage(
    points.map((point) => (Number.isFinite(point.tiltY) ? point.tiltY : 0)),
    Math.max(0, smoothingRadius)
  );
  const rotations = movingAverage(
    points.map((point) => (Number.isFinite(point.rotation) ? point.rotation : 0)),
    Math.max(0, smoothingRadius)
  );

  return {
    samples: normalizedArcLength.map((s, index) => ({
      s,
      pressure: pressures[index]!,
      tiltX: tiltsX[index]!,
      tiltY: tiltsY[index]!,
      rotation: rotations[index]!,
    })),
  };
}

export function sampleSplinePressureCurve(
  curve: SplinePressureCurve,
  normalizedArcLength: number
): SplinePressureSample {
  const samples = curve.samples;
  if (samples.length === 0) {
    return {
      s: 0,
      pressure: 0.5,
      tiltX: 0,
      tiltY: 0,
      rotation: 0,
    };
  }
  if (samples.length === 1) {
    return samples[0]!;
  }

  const target = Math.max(0, Math.min(1, normalizedArcLength));
  if (target <= samples[0]!.s) {
    return samples[0]!;
  }
  if (target >= samples[samples.length - 1]!.s) {
    return samples[samples.length - 1]!;
  }

  let low = 0;
  let high = samples.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const sample = samples[mid]!;
    if (sample.s < target) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const rightIndex = Math.min(samples.length - 1, Math.max(1, low));
  const leftIndex = rightIndex - 1;
  const left = samples[leftIndex]!;
  const right = samples[rightIndex]!;
  const span = Math.max(1e-6, right.s - left.s);
  const t = (target - left.s) / span;
  return interpolateSample(left, right, t);
}
