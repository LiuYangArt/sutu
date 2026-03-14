import { describe, expect, it } from 'vitest';
import { fitStrokeToCubicSpline } from '../splineStroke/fitStrokeToCubicSpline';
import type { StrokeCapturePoint } from '../splineStroke/types';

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

describe('fitStrokeToCubicSpline', () => {
  it('keeps only endpoints and major extrema for a simple S stroke', () => {
    const points: StrokeCapturePoint[] = [];
    for (let index = 0; index <= 240; index += 1) {
      const t = index / 240;
      const x = 20 + t * 360;
      const y = 140 + Math.sin(t * Math.PI * 2) * 82;
      points.push(createPoint(x, y));
    }

    const result = fitStrokeToCubicSpline(points, {
      maxAnchors: 8,
      minAnchorSpacingPx: 24,
    });

    expect(result.path.closed).toBe(false);
    expect(result.path.anchors.length).toBe(4);
    expect(result.path.anchors.map((anchor) => anchor.role)).toEqual([
      'endpoint',
      'turn',
      'turn',
      'endpoint',
    ]);
  });

  it('creates mirrored smooth handles for turn anchors', () => {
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

    expect(outDx).toBeCloseTo(-inDx, 4);
    expect(outDy).toBeCloseTo(-inDy, 4);
    expect(Math.hypot(outDx, outDy)).toBeGreaterThan(10);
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
    expect(result.path.closed).toBe(true);
    expect(result.path.anchors.length).toBeGreaterThanOrEqual(3);
    for (const anchor of result.path.anchors) {
      expect(Number.isFinite(anchor.handleIn.x)).toBe(true);
      expect(Number.isFinite(anchor.handleIn.y)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.x)).toBe(true);
      expect(Number.isFinite(anchor.handleOut.y)).toBe(true);
    }
  });
});
