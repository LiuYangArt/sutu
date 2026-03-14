import { describe, expect, it } from 'vitest';
import { buildSplinePressureCurve } from '../splineStroke/splinePressureCurve';
import { sampleSplineStroke } from '../splineStroke/sampleSplineStroke';
import type { SplinePathModel, StrokeCapturePoint } from '../splineStroke/types';

function createPressurePoint(
  x: number,
  y: number,
  pressure: number,
  timestampMs: number
): StrokeCapturePoint {
  return {
    x,
    y,
    pressure,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs,
    source: 'pointerevent',
    phase: 'move',
  };
}

describe('sampleSplineStroke', () => {
  it('returns ordered synthetic samples with smooth pressure interpolation', () => {
    const path: SplinePathModel = {
      closed: false,
      anchors: [
        {
          id: 'a0',
          x: 0,
          y: 0,
          handleIn: { x: 0, y: 0 },
          handleOut: { x: 40, y: 0 },
          kind: 'smooth',
          role: 'endpoint',
        },
        {
          id: 'a1',
          x: 80,
          y: 0,
          handleIn: { x: 40, y: 0 },
          handleOut: { x: 80, y: 0 },
          kind: 'smooth',
          role: 'endpoint',
        },
      ],
    };

    const pressureCurve = buildSplinePressureCurve([
      createPressurePoint(0, 0, 0.2, 0),
      createPressurePoint(40, 0, 0.45, 500),
      createPressurePoint(80, 0, 0.8, 1000),
    ]);

    const samples = sampleSplineStroke({
      path,
      pressureCurve,
      brushSnapshot: {
        size: 20,
        spacing: 0.1,
      },
    });

    expect(samples.length).toBeGreaterThan(2);
    expect(samples[0]!.x).toBeCloseTo(0, 4);
    expect(samples[samples.length - 1]!.x).toBeCloseTo(80, 2);

    for (const sample of samples) {
      expect(sample.pressure).toBeGreaterThanOrEqual(0);
      expect(sample.pressure).toBeLessThanOrEqual(1);
      expect(Number.isFinite(sample.x)).toBe(true);
      expect(Number.isFinite(sample.y)).toBe(true);
    }

    const pressureDiffs = samples
      .slice(1)
      .map((sample, index) => Math.abs(sample.pressure - samples[index]!.pressure));
    const maxPressureJump = Math.max(...pressureDiffs);
    expect(maxPressureJump).toBeLessThan(0.25);
  });
});
