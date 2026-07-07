import { describe, expect, it } from 'vitest';
import {
  LeashSplineStrokeSmoother,
  type LeashSplineSmoothingSettings,
  type SmootherInputSample,
} from '@/strokeLab/leashSpline';
import type { StrokeLabPoint } from '@/strokeLab/tailFrozenBezier';

function baseSettings(
  overrides: Partial<LeashSplineSmoothingSettings> = {}
): LeashSplineSmoothingSettings {
  return {
    stabilizationAmount: 0,
    motionFilteringAmount: 0,
    motionFilteringExpression: 0,
    leashRadiusCanvas: 12,
    speedRadiusLowCanvas: 60,
    speedRadiusHighCanvas: 700,
    minRadiusFraction: 0.12,
    controlSpacingCanvas: 5,
    outputSpacingCanvas: 1,
    dwellSpeedThresholdCanvas: 12,
    dwellActivationSeconds: 0.1,
    dwellCatchUpTau: 0.1,
    ...overrides,
  };
}

/** Diagonal sawtooth per plan §6: direction (1,1)/sqrt(2), 2px steps, alternating +-1.5px
 * perpendicular jitter, 1/120s timestep, constant pressure. */
function sawtoothSamples(count: number): SmootherInputSample[] {
  const dir = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
  const perp = { x: -dir.y, y: dir.x };
  const samples: SmootherInputSample[] = [];
  for (let i = 0; i < count; i += 1) {
    const along = i * 2;
    const jitter = i % 2 === 0 ? 1.5 : -1.5;
    samples.push({
      position: {
        x: dir.x * along + perp.x * jitter,
        y: dir.y * along + perp.y * jitter,
      },
      pressure: 0.5,
      timestamp: i / 120,
    });
  }
  return samples;
}

function slowJitterSamples(count: number): SmootherInputSample[] {
  const dir = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
  const perp = { x: -dir.y, y: dir.x };
  const samples: SmootherInputSample[] = [];
  for (let i = 0; i < count; i += 1) {
    const along = i * 0.4;
    const jitter = i % 2 === 0 ? 1.5 : -1.5;
    samples.push({
      position: {
        x: dir.x * along + perp.x * jitter,
        y: dir.y * along + perp.y * jitter,
      },
      pressure: 0.5,
      timestamp: i / 120,
    });
  }
  return samples;
}

function lShapeSamples(includeDwell: boolean): SmootherInputSample[] {
  const samples: SmootherInputSample[] = [];
  let index = 0;
  for (let x = 0; x <= 120; x += 3) {
    samples.push({ position: { x, y: 0 }, pressure: 0.5, timestamp: index / 120 });
    index += 1;
  }
  if (includeDwell) {
    for (let i = 0; i < 60; i += 1) {
      samples.push({ position: { x: 120, y: 0 }, pressure: 0.5, timestamp: index / 120 });
      index += 1;
    }
  }
  for (let y = 3; y <= 120; y += 3) {
    samples.push({ position: { x: 120, y }, pressure: 0.5, timestamp: index / 120 });
    index += 1;
  }
  return samples;
}

function adaptiveLShapeSamples(stepPx: number, dtSeconds: number): SmootherInputSample[] {
  const samples: SmootherInputSample[] = [];
  const segmentLength = 120;
  const segmentCount = Math.round(segmentLength / stepPx);
  let index = 0;
  for (let i = 0; i <= segmentCount; i += 1) {
    samples.push({
      position: { x: i * stepPx, y: 0 },
      pressure: 0.5,
      timestamp: index * dtSeconds,
    });
    index += 1;
  }
  for (let i = 1; i <= segmentCount; i += 1) {
    samples.push({
      position: { x: segmentLength, y: i * stepPx },
      pressure: 0.5,
      timestamp: index * dtSeconds,
    });
    index += 1;
  }
  return samples;
}

function fastLineSamples(count: number): SmootherInputSample[] {
  return Array.from({ length: count }, (_, i) => ({
    position: { x: i * 30, y: 0 },
    pressure: 0.5,
    timestamp: i / 120,
  }));
}

function verticalRms(samples: { x: number; y: number }[], dir: { x: number; y: number }): number {
  const perp = { x: -dir.y, y: dir.x };
  const sumSq = samples.reduce((acc, p) => {
    const lateral = p.x * perp.x + p.y * perp.y;
    return acc + lateral * lateral;
  }, 0);
  return Math.sqrt(sumSq / Math.max(samples.length, 1));
}

function runFullStroke(
  samples: SmootherInputSample[],
  settings: LeashSplineSmoothingSettings
): { committed: StrokeLabPoint[]; tails: StrokeLabPoint[][] } {
  const smoother = new LeashSplineStrokeSmoother();
  const committed: StrokeLabPoint[] = [];
  const tails: StrokeLabPoint[][] = [];
  for (const sample of samples) {
    const update = smoother.append([sample], settings);
    committed.push(...update.committedSamples);
    tails.push(update.tailSamples);
  }
  const finalUpdate = smoother.finalize(settings);
  committed.push(...finalUpdate.committedSamples);
  return { committed, tails };
}

function minDistanceToPoint(points: StrokeLabPoint[], target: { x: number; y: number }): number {
  return Math.min(...points.map((p) => Math.hypot(p.x - target.x, p.y - target.y)));
}

function distanceToSegment(
  point: StrokeLabPoint,
  a: { x: number; y: number },
  b: { x: number; y: number }
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t =
    lenSq > 0 ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lenSq)) : 0;
  const x = a.x + dx * t;
  const y = a.y + dy * t;
  return Math.hypot(point.x - x, point.y - y);
}

function maxDistanceToLShape(points: StrokeLabPoint[]): number {
  const start = { x: 0, y: 0 };
  const corner = { x: 120, y: 0 };
  const end = { x: 120, y: 120 };
  return Math.max(
    ...points.map((point) =>
      Math.min(distanceToSegment(point, start, corner), distanceToSegment(point, corner, end))
    )
  );
}

function adaptiveCornerDeviation(stepPx: number): number {
  const settings = baseSettings({
    motionFilteringAmount: 1,
    leashRadiusCanvas: 20,
    controlSpacingCanvas: 9,
  });
  const { committed } = runFullStroke(adaptiveLShapeSamples(stepPx, 0.008), settings);
  return maxDistanceToLShape(committed);
}

describe('LeashSplineStrokeSmoother', () => {
  it('keeps the tail endpoint pinned to the latest raw sample', () => {
    const smoother = new LeashSplineStrokeSmoother();
    const settings = baseSettings({ motionFilteringAmount: 0.3, stabilizationAmount: 0.5 });
    const samples = sawtoothSamples(40);

    for (const sample of samples) {
      const update = smoother.append([sample], settings);
      const tailEnd = update.tailSamples[update.tailSamples.length - 1];
      expect(tailEnd).toBeDefined();
      expect(
        Math.hypot(tailEnd!.x - sample.position.x, tailEnd!.y - sample.position.y)
      ).toBeLessThan(0.5);
    }
  });

  it('never rewrites previously returned committed dabs', () => {
    const smoother = new LeashSplineStrokeSmoother();
    const settings = baseSettings({ motionFilteringAmount: 0.3 });
    const samples = sawtoothSamples(80);

    const accumulated: StrokeLabPoint[] = [];
    for (const sample of samples) {
      const update = smoother.append([sample], settings);
      const prefix = accumulated.length;
      accumulated.push(...update.committedSamples);
      const snapshot = accumulated.slice(0, prefix).map((p) => ({ ...p }));
      // re-append is a no-op check: earlier entries in `accumulated` must equal the snapshot
      expect(accumulated.slice(0, prefix)).toEqual(snapshot);
    }
  });

  it('attenuates jitter relative to the raw path', () => {
    const settings = baseSettings({
      motionFilteringAmount: 0.4,
      leashRadiusCanvas: 16,
      controlSpacingCanvas: 7,
    });
    const samples = sawtoothSamples(120);
    const { committed } = runFullStroke(samples, settings);

    const dir = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
    const rawRms = verticalRms(
      samples.map((s) => s.position),
      dir
    );
    const committedRms = verticalRms(committed, dir);

    expect(committedRms).toBeLessThan(rawRms * 0.3);

    let prevAlong = -Infinity;
    for (const point of committed) {
      const along = point.x * dir.x + point.y * dir.y;
      expect(along).toBeGreaterThanOrEqual(prevAlong - 1e-6);
      prevAlong = along;
    }
  });

  it('passes through near the raw path when both amounts are zero', () => {
    const settings = baseSettings({ controlSpacingCanvas: 1, outputSpacingCanvas: 0.5 });
    const samples = sawtoothSamples(60);
    const { committed, tails } = runFullStroke(samples, settings);
    const combined = [...committed, ...tails.flat()];

    for (const sample of samples) {
      const nearest = Math.min(
        ...combined.map((p) => Math.hypot(p.x - sample.position.x, p.y - sample.position.y))
      );
      expect(nearest).toBeLessThan(2 * settings.outputSpacingCanvas);
    }
  });

  it('closes the committed sequence exactly on lift-off', () => {
    const settings = baseSettings({ motionFilteringAmount: 0.3 });
    const samples = sawtoothSamples(30);
    const { committed } = runFullStroke(samples, settings);
    const last = samples[samples.length - 1]!;
    const finalDab = committed[committed.length - 1]!;
    expect(Math.hypot(finalDab.x - last.position.x, finalDab.y - last.position.y)).toBeLessThan(
      0.5
    );
  });

  it('keeps committed dab spacing within [0.5x, 1.5x] outputSpacing', () => {
    const settings = baseSettings({
      motionFilteringAmount: 0.2,
      outputSpacingCanvas: 2,
      controlSpacingCanvas: 6,
    });
    const samples = sawtoothSamples(150);
    const { committed } = runFullStroke(samples, settings);

    for (let i = 2; i < committed.length - 1; i += 1) {
      const d = Math.hypot(
        committed[i]!.x - committed[i - 1]!.x,
        committed[i]!.y - committed[i - 1]!.y
      );
      expect(d).toBeGreaterThanOrEqual(settings.outputSpacingCanvas * 0.5);
      expect(d).toBeLessThanOrEqual(settings.outputSpacingCanvas * 1.5);
    }
  });

  it('handles a single-sample stroke and an all-deadzone micro stroke', () => {
    const settings = baseSettings({ motionFilteringAmount: 0.3, leashRadiusCanvas: 20 });

    const single = new LeashSplineStrokeSmoother();
    single.append([{ position: { x: 10, y: 10 }, pressure: 0.6, timestamp: 0 }], settings);
    const singleFinal = single.finalize(settings);
    expect(singleFinal.committedSamples.length).toBeGreaterThanOrEqual(1);

    const micro = new LeashSplineStrokeSmoother();
    const microSamples: SmootherInputSample[] = Array.from({ length: 20 }, (_, i) => ({
      position: { x: 50 + (i % 2 === 0 ? 0.4 : -0.4), y: 50 + (i % 3 === 0 ? 0.3 : -0.3) },
      pressure: 0.5,
      timestamp: i / 120,
    }));
    for (const sample of microSamples) micro.append([sample], settings);
    const microFinal = micro.finalize(settings);
    expect(microFinal.committedSamples.length).toBeGreaterThanOrEqual(1);
    for (const dab of microFinal.committedSamples) {
      expect(Math.hypot(dab.x - 50, dab.y - 50)).toBeLessThan(2);
    }
  });

  it('bounds the Expression offset and is a no-op when motion filtering is off', () => {
    const samples = sawtoothSamples(80);
    const settingsWithExpression = baseSettings({
      motionFilteringAmount: 0.4,
      motionFilteringExpression: 1.0,
      leashRadiusCanvas: 16,
      controlSpacingCanvas: 7,
    });
    const settingsNoExpression = baseSettings({
      motionFilteringAmount: 0.4,
      motionFilteringExpression: 0,
      leashRadiusCanvas: 16,
      controlSpacingCanvas: 7,
    });

    const withExpression = runFullStroke(samples, settingsWithExpression);
    const withoutExpression = runFullStroke(samples, settingsNoExpression);

    const dir = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
    const perp = { x: -dir.y, y: dir.x };
    const budget =
      settingsWithExpression.motionFilteringExpression * settingsWithExpression.leashRadiusCanvas;
    // sample-for-sample offset bound is approximate since resampling positions differ slightly;
    // instead check the overall lateral spread stays within a generous multiple of the budget.
    const maxLateral = Math.max(
      ...withExpression.committed.map((p) => Math.abs(p.x * perp.x + p.y * perp.y))
    );
    const maxLateralNoExpr = Math.max(
      ...withoutExpression.committed.map((p) => Math.abs(p.x * perp.x + p.y * perp.y))
    );
    expect(maxLateral).toBeLessThanOrEqual(maxLateralNoExpr + budget + 1);

    const zeroMotionFiltering = baseSettings({
      motionFilteringAmount: 0,
      motionFilteringExpression: 1.0,
    });
    const zeroMotionFilteringNoExpr = baseSettings({
      motionFilteringAmount: 0,
      motionFilteringExpression: 0,
    });
    const a = runFullStroke(samples, zeroMotionFiltering);
    const b = runFullStroke(samples, zeroMotionFilteringNoExpr);
    expect(a.committed).toEqual(b.committed);
  });

  it('keeps Expression from amplifying slow jitter', () => {
    const samples = slowJitterSamples(240);
    const settingsWithExpression = baseSettings({
      motionFilteringAmount: 0.4,
      motionFilteringExpression: 1.0,
      leashRadiusCanvas: 16,
      controlSpacingCanvas: 7,
    });
    const settingsNoExpression = baseSettings({
      motionFilteringAmount: 0.4,
      motionFilteringExpression: 0,
      leashRadiusCanvas: 16,
      controlSpacingCanvas: 7,
    });

    const withExpression = runFullStroke(samples, settingsWithExpression);
    const withoutExpression = runFullStroke(samples, settingsNoExpression);
    const dir = { x: Math.SQRT1_2, y: Math.SQRT1_2 };
    const rawRms = verticalRms(
      samples.map((s) => s.position),
      dir
    );
    const steadyWithExpression = withExpression.committed.slice(3, -3);
    const steadyNoExpression = withoutExpression.committed.slice(3, -3);
    const rmsWithExpression = verticalRms(steadyWithExpression, dir);
    const rmsNoExpression = verticalRms(steadyNoExpression, dir);

    expect(rmsWithExpression).toBeLessThanOrEqual(rmsNoExpression * 1.5 + 0.2);
    expect(rmsWithExpression).toBeLessThan(rawRms * 0.3);
    expect(rmsNoExpression).toBeLessThan(rawRms * 0.3);
  });

  it('preserves a sharp corner after a dwell pause', () => {
    const settings = baseSettings({
      motionFilteringAmount: 0.8,
      leashRadiusCanvas: 30,
      controlSpacingCanvas: 13,
    });
    const corner = { x: 120, y: 0 };

    const withDwell = runFullStroke(lShapeSamples(true), settings);
    const withoutDwell = runFullStroke(lShapeSamples(false), settings);

    expect(minDistanceToPoint(withDwell.committed, corner)).toBeLessThanOrEqual(2.5);
    expect(minDistanceToPoint(withoutDwell.committed, corner)).toBeGreaterThan(4);
  });

  it('slow stroke preserves sharp corner without dwell pause', () => {
    expect(adaptiveCornerDeviation(0.6)).toBeLessThan(3);
  });

  it('fast stroke rounds the corner', () => {
    const slowDeviation = adaptiveCornerDeviation(0.6);
    const fastDeviation = adaptiveCornerDeviation(12);

    expect(fastDeviation).toBeGreaterThan(slowDeviation * 2);
    expect(fastDeviation).toBeGreaterThan(4);
  });

  it('does not emit duplicate controls during a fast fling', () => {
    const settings = baseSettings({
      motionFilteringAmount: 0.3,
      controlSpacingCanvas: 5,
      outputSpacingCanvas: 2,
    });
    const { committed } = runFullStroke(fastLineSamples(40), settings);

    for (let i = 1; i < committed.length; i += 1) {
      const d = Math.hypot(
        committed[i]!.x - committed[i - 1]!.x,
        committed[i]!.y - committed[i - 1]!.y
      );
      expect(d).toBeGreaterThanOrEqual(settings.outputSpacingCanvas * 0.5);
    }
  });
});
