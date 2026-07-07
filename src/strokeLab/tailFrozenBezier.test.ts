import { describe, expect, it } from 'vitest';
import {
  TailFrozenBezierSession,
  type CubicBezierSegment,
  type StrokeLabPoint,
} from '@/strokeLab/tailFrozenBezier';

const settings = {
  mutableRadiusPx: 48,
  fitErrorPx: 3,
  maxTailSamples: 24,
  basicSmoothingEnabled: false,
  basicSmoothingStepPx: 6,
  tailStability: 0,
};

describe('TailFrozenBezierSession', () => {
  it('pins the active tail endpoint to the latest input point', () => {
    const session = new TailFrozenBezierSession();
    const points = Array.from({ length: 12 }, (_, index) => point(index * 10, index * 4));

    const update = session.append(points, settings);
    const latest = points[points.length - 1]!;
    const tailEnd = update.tailSegments[update.tailSegments.length - 1]?.p3;

    expect(tailEnd).toMatchObject(latest);
  });

  it('freezes old segments instead of refitting the whole stroke', () => {
    const session = new TailFrozenBezierSession();
    const tightSettings = { ...settings, mutableRadiusPx: 28, fitErrorPx: 1.5 };
    let frozenPrefix = '';

    for (let index = 0; index < 18; index += 1) {
      const update = session.append([point(index * 18, index * 8)], tightSettings);
      if (update.frozenSegments.length >= 2) {
        frozenPrefix = JSON.stringify(update.frozenSegments.slice(0, 2));
        break;
      }
    }

    expect(frozenPrefix).not.toBe('');

    let latestFrozenPrefix = '';
    for (let index = 18; index < 34; index += 1) {
      const update = session.append([point(index * 18, index * 8)], tightSettings);
      latestFrozenPrefix = JSON.stringify(update.frozenSegments.slice(0, 2));
    }

    expect(latestFrozenPrefix).toBe(frozenPrefix);
  });

  it('reduces synthetic diagonal jitter while preserving the endpoint', () => {
    const session = new TailFrozenBezierSession();
    const raw = Array.from({ length: 22 }, (_, index) => {
      const base = index * 9;
      return point(base, base + (index % 2 === 0 ? 7 : -7));
    });

    const update = session.append(raw, { ...settings, mutableRadiusPx: 220, fitErrorPx: 8 });
    const fittedPoints = update.tailSamples;

    expect(crossAxisRms(fittedPoints)).toBeLessThan(crossAxisRms(raw));
    expect(update.tailSegments[update.tailSegments.length - 1]?.p3).toMatchObject(
      raw[raw.length - 1]!
    );
  });

  it('can apply desktop basic smoothing without moving the endpoint', () => {
    const session = new TailFrozenBezierSession();
    const raw = [point(0, 0), point(32, 18), point(64, 60), point(96, 78)];

    const update = session.append(raw, {
      ...settings,
      mutableRadiusPx: 180,
      basicSmoothingEnabled: true,
    });

    expect(update.tailSamples.length).toBeGreaterThan(raw.length);
    expect(update.tailSegments[update.tailSegments.length - 1]?.p3).toMatchObject(
      raw[raw.length - 1]!
    );
  });

  it('keeps the frozen prefix connected to the mutable tail after resampling', () => {
    const session = new TailFrozenBezierSession();
    const stressedSettings = {
      ...settings,
      mutableRadiusPx: 145,
      fitErrorPx: 17.7,
      basicSmoothingEnabled: true,
      basicSmoothingStepPx: 6,
      tailStability: 0.1,
    };
    let latest = session.append([], stressedSettings);

    for (let index = 0; index < 42; index += 1) {
      latest = session.append(
        [point(80 + index * 12, 120 + Math.sin(index * 0.45) * 70)],
        stressedSettings
      );
    }

    const lastFrozen = latest.frozenSegments[latest.frozenSegments.length - 1];
    const firstTail = latest.tailSegments[0];
    expect(lastFrozen).toBeDefined();
    expect(firstTail).toBeDefined();
    expect(distance(lastFrozen!.p3, firstTail!.p0)).toBeLessThan(0.001);
  });

  it('keeps fitted segment geometry stable when screen-space settings are converted by zoom', () => {
    const screenStroke = Array.from({ length: 18 }, (_, index) => {
      const x = 24 + index * 16;
      return point(x, 80 + Math.sin(index * 0.52) * 36);
    });

    const normalZoom = fitScreenStroke(screenStroke, 1);
    const zoomed = fitScreenStroke(screenStroke, 2);

    expect(zoomed.length).toBe(normalZoom.length);
    for (const index of normalZoom.keys()) {
      expectPointClose(zoomed[index]!.p0, normalZoom[index]!.p0);
      expectPointClose(zoomed[index]!.p1, normalZoom[index]!.p1);
      expectPointClose(zoomed[index]!.p2, normalZoom[index]!.p2);
      expectPointClose(zoomed[index]!.p3, normalZoom[index]!.p3);
    }
  });
});

function point(x: number, y: number): StrokeLabPoint {
  return { x, y, pressure: 0.65 };
}

function crossAxisRms(points: StrokeLabPoint[]): number {
  const sum = points.reduce((total, current) => {
    const crossAxis = (current.y - current.x) / Math.SQRT2;
    return total + crossAxis * crossAxis;
  }, 0);
  return Math.sqrt(sum / Math.max(points.length, 1));
}

function distance(a: StrokeLabPoint, b: StrokeLabPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function fitScreenStroke(screenPoints: StrokeLabPoint[], zoom: number): CubicBezierSegment[] {
  const canvasPoints = screenPoints.map((point) => ({
    x: point.x / zoom,
    y: point.y / zoom,
    pressure: point.pressure,
  }));
  const session = new TailFrozenBezierSession();
  const update = session.append(canvasPoints, {
    ...settings,
    mutableRadiusPx: 96 / zoom,
    fitErrorPx: 4 / zoom,
    basicSmoothingEnabled: true,
    basicSmoothingStepPx: 6 / zoom,
  });

  return update.tailSegments.map((segment) => ({
    ...segment,
    p0: scalePoint(segment.p0, zoom),
    p1: scalePoint(segment.p1, zoom),
    p2: scalePoint(segment.p2, zoom),
    p3: scalePoint(segment.p3, zoom),
  }));
}

function scalePoint(point: StrokeLabPoint, scale: number): StrokeLabPoint {
  return {
    x: point.x * scale,
    y: point.y * scale,
    pressure: point.pressure,
  };
}

function expectPointClose(received: StrokeLabPoint, expected: StrokeLabPoint): void {
  expect(received.x).toBeCloseTo(expected.x, 3);
  expect(received.y).toBeCloseTo(expected.y, 3);
}
