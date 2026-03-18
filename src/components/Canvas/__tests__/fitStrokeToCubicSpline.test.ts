import { describe, expect, it } from 'vitest';
import { fitStrokeToCubicSpline } from '../splineStroke/fitStrokeToCubicSpline';
import { pruneRedundantSupportAnchors } from '../splineStroke/openStrokeFit';
import { resampleStrokeByArcLength } from '../splineStroke/openStrokeResample';
import type { StrokeCapturePoint } from '../splineStroke/types';
import { ARC_CASE_20260314 } from './fixtures/splineArcCase20260314';
import {
  createCanonicalCArcPoints,
  createCanonicalSArcPoints,
  createCanonicalTripleWavePoints,
} from './fixtures/splineDensityFixtures';

function createPoint(x: number, y: number, pressure = 0.5): StrokeCapturePoint {
  return {
    x,
    y,
    pressure,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs: x,
    source: 'pointerevent',
    phase: 'move',
  };
}

function smoothOpenPoints(
  points: Array<{ x: number; y: number }>,
  passes: number
): Array<{ x: number; y: number }> {
  if (passes <= 0 || points.length <= 2) {
    return points.slice();
  }
  let current = points.slice();
  for (let pass = 0; pass < passes; pass += 1) {
    current = current.map((point, index) => {
      if (index === 0 || index === current.length - 1) {
        return { ...point };
      }
      const previous = current[index - 1]!;
      const next = current[index + 1]!;
      return {
        x: previous.x * 0.25 + point.x * 0.5 + next.x * 0.25,
        y: previous.y * 0.25 + point.y * 0.5 + next.y * 0.25,
      };
    });
  }
  return current;
}

describe('fitStrokeToCubicSpline', () => {
  it('keeps only endpoints and major extrema for a simple S stroke', () => {
    const points = createCanonicalSArcPoints(240);

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 24,
    });

    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.length).toBe(4);
    expect(result.path.anchors[0]!.role).toBe('endpoint');
    expect(result.path.anchors[result.path.anchors.length - 1]!.role).toBe('endpoint');
    expect(result.path.anchors.slice(1, -1).every((anchor) => anchor.role === 'turn')).toBe(true);
  });

  it('creates non-collapsed smooth handles for turn anchors', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 140; index += 1) {
      const x = index * 2;
      const y = 120 + Math.sin((index / 140) * Math.PI * 2.1) * 70;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points);
    const turnAnchor = result.path.anchors.find((anchor) => anchor.role === 'turn');

    expect(turnAnchor).toBeDefined();
    expect(turnAnchor!.kind).toBe('smooth');

    const inDx = turnAnchor!.handleIn.x - turnAnchor!.x;
    const inDy = turnAnchor!.handleIn.y - turnAnchor!.y;
    const outDx = turnAnchor!.handleOut.x - turnAnchor!.x;
    const outDy = turnAnchor!.handleOut.y - turnAnchor!.y;

    expect(Math.hypot(inDx, inDy)).toBeGreaterThan(10);
    expect(Math.hypot(outDx, outDy)).toBeGreaterThan(10);
    expect(inDx * outDx + inDy * outDy).toBeLessThan(0);
  });

  it('does not add support anchors in a single-bend C stroke', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 100; index += 1) {
      const t = index / 100;
      const x = 20 + t * 220;
      const y = 140 - Math.sin(t * Math.PI) * 96;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 6,
      minAnchorSpacingPx: 20,
    });

    expect(result.path.anchors.length).toBe(3);
    expect(result.path.anchors.every((anchor) => anchor.role !== 'support')).toBe(true);
  });

  it('filters tiny endpoint-near turn candidates in long arcs', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 260; index += 1) {
      const t = index / 260;
      const x = 16 + t * 420;
      const baseY = 220 - Math.sin(t * Math.PI) * 102;
      const headNoise = t < 0.08 ? Math.sin(t * 68) * 7 : 0;
      const y = baseY + headNoise;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 24,
    });

    expect(result.path.anchors.length).toBeLessThanOrEqual(3);
    if (result.path.anchors.length === 3) {
      const head = result.path.anchors[0]!;
      const mid = result.path.anchors[1]!;
      const tail = result.path.anchors[2]!;
      expect(Math.hypot(mid.x - head.x, mid.y - head.y)).toBeGreaterThan(40);
      expect(Math.hypot(tail.x - mid.x, tail.y - mid.y)).toBeGreaterThan(40);
    }
  });

  it('collapses endpoint handles to the anchor position', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index < 120; index += 1) {
      const x = index * 2.1;
      const y = Math.sin(index / 18) * 12 + index * 0.08;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points);
    const first = result.path.anchors[0]!;
    const last = result.path.anchors[result.path.anchors.length - 1]!;

    expect(first.handleIn.x).toBeCloseTo(first.x, 5);
    expect(first.handleOut.y).toBeCloseTo(first.y, 5);
    expect(last.handleIn.x).toBeCloseTo(last.x, 5);
    expect(last.handleOut.y).toBeCloseTo(last.y, 5);
  });

  it('keeps non-endpoint handles non-collapsed', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 220; index += 1) {
      const t = index / 220;
      const x = 28 + t * 340;
      const y = 160 + Math.sin(t * Math.PI * 2) * 68;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 24,
    });

    const middleAnchors = result.path.anchors.slice(1, -1);
    expect(middleAnchors.length).toBeGreaterThan(0);
    for (const anchor of middleAnchors) {
      const handleInDistance = Math.hypot(
        anchor.handleIn.x - anchor.x,
        anchor.handleIn.y - anchor.y
      );
      const handleOutDistance = Math.hypot(
        anchor.handleOut.x - anchor.x,
        anchor.handleOut.y - anchor.y
      );
      expect(handleInDistance).toBeGreaterThan(0.5);
      expect(handleOutDistance).toBeGreaterThan(0.5);
    }
  });

  it('auto-closes near-loop strokes and keeps handles finite', () => {
    const points: StrokeCapturePoint[] = [];
    const count = 42;
    for (let index = 0; index < count; index += 1) {
      const t = (index / (count - 1)) * Math.PI * 2;
      const x = 100 + Math.cos(t) * 40;
      const y = 120 + Math.sin(t) * 26;
      points.push(createPoint(x, y, 0.45 + index * 0.002));
    }
    points[points.length - 1] = createPoint(points[0]!.x + 2, points[0]!.y + 1, 0.5);

    const result = fitStrokeToCubicSpline(points, {
      closeThresholdPx: 6,
    });

    expect(result.autoClosed).toBe(true);
    expect(result.canConvertToCircle).toBe(false);
    expect(result.convertedToCircle).toBe(false);
    expect(result.path.closed).toBe(true);
    expect(result.path.anchors.length).toBeGreaterThanOrEqual(3);
    for (const anchor of result.path.anchors) {
      expect(Number.isFinite(anchor.handleIn.x)).toBe(true);
      expect(Number.isFinite(anchor.handleIn.y)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.x)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.y)).toBe(true);
    }
  });

  it('forces near-loop open strokes to closed ellipse spline', () => {
    const points: StrokeCapturePoint[] = [];
    const count = 160;
    const start = 0.08;
    const end = Math.PI * 2 - 0.08;
    for (let index = 0; index < count; index += 1) {
      const t = start + ((end - start) * index) / (count - 1);
      const x = 220 + Math.cos(t) * 86;
      const y = 180 + Math.sin(t) * 134;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      closeThresholdPx: 4,
      maxAnchors: 8,
    });

    expect(result.path.closed).toBe(true);
    expect(result.autoClosed).toBe(true);
    expect(result.canConvertToCircle).toBe(true);
    expect(result.convertedToCircle).toBe(true);
    expect(result.path.anchors.length).toBe(4);
    expect(result.path.anchors.every((anchor) => anchor.role === 'turn')).toBe(true);
    for (const anchor of result.path.anchors) {
      expect(Number.isFinite(anchor.handleIn.x)).toBe(true);
      expect(Number.isFinite(anchor.handleIn.y)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.x)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.y)).toBe(true);
    }
  });

  it('keeps more turning anchors for dense zigzag skeleton strokes', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 360; index += 1) {
      const t = index / 360;
      const x = 18 + t * 520;
      const y = 160 + Math.sin(t * Math.PI * 6.2) * 92;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 9,
      minAnchorSpacingPx: 24,
    });

    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.length).toBeGreaterThanOrEqual(7);
    expect(result.path.anchors.length).toBeLessThanOrEqual(11);
    const turnCount = result.path.anchors.filter((anchor) => anchor.role === 'turn').length;
    expect(turnCount).toBeGreaterThanOrEqual(5);
    expect(result.softBudgetExceeded).toBe(result.path.anchors.length > 9);
  });

  it('compresses noisy monotonic arc into a single interior turn anchor', () => {
    const points: StrokeCapturePoint[] = [];
    const count = 260;
    const start = -Math.PI * 0.48;
    const end = Math.PI * 0.5;
    for (let index = 0; index < count; index += 1) {
      const t = start + ((end - start) * index) / (count - 1);
      const radiusX = 140;
      const radiusY = 220;
      const baseX = 320 + Math.cos(t) * radiusX;
      const baseY = 260 + Math.sin(t) * radiusY;
      const nx = Math.cos(t);
      const ny = Math.sin(t);
      const jitter =
        Math.sin((index / (count - 1)) * Math.PI * 3.6) * 4 +
        Math.sin((index / (count - 1)) * Math.PI * 8.2) * 1.5;
      points.push(createPoint(baseX + nx * jitter, baseY + ny * jitter));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 22,
      smoothingPasses: 3,
    });

    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.length).toBeLessThanOrEqual(3);
    expect(result.path.anchors.map((anchor) => anchor.role)).toEqual([
      'endpoint',
      'turn',
      'endpoint',
    ]);
  });

  it('keeps near-loop stroke as normal spline when ellipse preference is disabled', () => {
    const points: StrokeCapturePoint[] = [];
    const count = 160;
    const start = 0.08;
    const end = Math.PI * 2 - 0.08;
    for (let index = 0; index < count; index += 1) {
      const t = start + ((end - start) * index) / (count - 1);
      const x = 220 + Math.cos(t) * 86;
      const y = 180 + Math.sin(t) * 134;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      closeThresholdPx: 4,
      maxAnchors: 8,
      preferNearLoopEllipse: false,
    });

    expect(result.canConvertToCircle).toBe(true);
    expect(result.convertedToCircle).toBe(false);
    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.length).toBeGreaterThanOrEqual(3);
  });

  it('reduces real captured monotonic arc from 2026-03-14 to minimal anchors', () => {
    const points = ARC_CASE_20260314.map(([x, y], index) => createPoint(x, y, 0.5 + index * 1e-4));

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 22,
      smoothingPasses: 3,
      preferNearLoopEllipse: false,
    });

    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.map((anchor) => anchor.role)).toEqual([
      'endpoint',
      'turn',
      'endpoint',
    ]);
  });

  it('keeps canonical C arc anchor count stable across sampling densities', () => {
    const densities = [60, 120, 240, 480];
    const anchorCounts = densities.map(
      (sampleCount) =>
        fitStrokeToCubicSpline(createCanonicalCArcPoints(sampleCount), {
          maxAnchors: 8,
          minAnchorSpacingPx: 22,
          preferNearLoopEllipse: false,
        }).path.anchors.length
    );

    expect(anchorCounts).toEqual([3, 3, 3, 3]);
  });

  it('keeps canonical S curve anchor count stable across sampling densities', () => {
    const densities = [60, 120, 240, 480];
    const results = densities.map((sampleCount) =>
      fitStrokeToCubicSpline(createCanonicalSArcPoints(sampleCount), {
        maxAnchors: 8,
        minAnchorSpacingPx: 24,
        preferNearLoopEllipse: false,
      })
    );
    const anchorCounts = results.map((result) => result.path.anchors.length);

    expect(new Set(anchorCounts).size).toBe(1);
    expect(anchorCounts[0]!).toBe(4);
  });

  it('keeps three-bend open wave anchor count stable across sampling densities', () => {
    const densities = [60, 120, 240, 480];
    const results = densities.map((sampleCount) =>
      fitStrokeToCubicSpline(createCanonicalTripleWavePoints(sampleCount), {
        maxAnchors: 9,
        minAnchorSpacingPx: 24,
        preferNearLoopEllipse: false,
      })
    );
    const anchorCounts = results.map((result) => result.path.anchors.length);

    expect(new Set(anchorCounts).size).toBe(1);
    expect(anchorCounts[0]!).toBe(5);
    for (const result of results) {
      expect(result.path.anchors.map((anchor) => anchor.role)).toEqual([
        'endpoint',
        'turn',
        'turn',
        'turn',
        'endpoint',
      ]);
    }
  });

  it('prunes redundant support anchors after fit settles', () => {
    const smoothed = smoothOpenPoints(
      resampleStrokeByArcLength(
        createCanonicalSArcPoints(240).map((point) => ({ x: point.x, y: point.y })),
        3
      ),
      3
    );

    const pruned = pruneRedundantSupportAnchors(
      smoothed,
      [0, 42, 59, 84, 126, 150, 168],
      ['endpoint', 'turn', 'support', 'turn', 'turn', 'support', 'endpoint'],
      {
        maxErrorPx: 19.2,
        meanErrorPx: 8.1,
      }
    );

    expect(pruned.anchorIndices).toEqual([0, 42, 126, 168]);
    expect(pruned.roles).toEqual(['endpoint', 'turn', 'turn', 'endpoint']);
  });
});
