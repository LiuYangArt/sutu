import { describe, expect, it } from 'vitest';
import { fitStrokeToCubicSpline } from '../splineStroke/fitStrokeToCubicSpline';
import type { StrokeCapturePhase, StrokeCapturePoint } from '../splineStroke/types';

declare const require: (id: 'fs') => {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
};

const { existsSync, readFileSync } = require('fs');

const LATEST_TRACE_PATH =
  'C:\\Users\\LiuYang\\AppData\\Roaming\\com.sutu\\debug-data\\spline-lab\\latest.json';

interface TraceSampleLike {
  type?: unknown;
  x?: unknown;
  y?: unknown;
  pressure?: unknown;
  tiltX?: unknown;
  tiltY?: unknown;
  timeMs?: unknown;
}

interface TraceCaptureLike {
  samples?: unknown;
}

interface TraceArtifactLike {
  capture?: TraceCaptureLike;
}

function toNumberOrFallback(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback;
}

function resolveSampleType(sample: TraceSampleLike): 'pointerdown' | 'pointermove' | 'pointerup' {
  if (sample.type === 'pointerdown' || sample.type === 'pointerup') {
    return sample.type;
  }
  return 'pointermove';
}

function resolveSamplePhase(type: 'pointerdown' | 'pointermove' | 'pointerup'): StrokeCapturePhase {
  switch (type) {
    case 'pointerdown':
      return 'down';
    case 'pointerup':
      return 'up';
    default:
      return 'move';
  }
}

function toStrokePoint(sample: TraceSampleLike): StrokeCapturePoint {
  const type = resolveSampleType(sample);
  return {
    x: toNumberOrFallback(sample.x, 0),
    y: toNumberOrFallback(sample.y, 0),
    pressure: toNumberOrFallback(sample.pressure, 0.5),
    tiltX: toNumberOrFallback(sample.tiltX, 0),
    tiltY: toNumberOrFallback(sample.tiltY, 0),
    rotation: 0,
    timestampMs: toNumberOrFallback(sample.timeMs, 0),
    source: 'pointerevent',
    phase: resolveSamplePhase(type),
  };
}

function extractTraceSamples(raw: unknown): TraceSampleLike[] {
  const artifact = raw as TraceArtifactLike | null;
  return Array.isArray(artifact?.capture?.samples)
    ? (artifact.capture.samples as TraceSampleLike[])
    : [];
}

function extractStrokes(samples: readonly TraceSampleLike[]): StrokeCapturePoint[][] {
  const strokes: StrokeCapturePoint[][] = [];
  let active: StrokeCapturePoint[] = [];

  for (const sample of samples) {
    const type = resolveSampleType(sample);
    if (type === 'pointerdown') {
      if (active.length > 0) {
        strokes.push(active);
      }
      active = [toStrokePoint(sample)];
      continue;
    }
    if (active.length <= 0) {
      continue;
    }
    active.push(toStrokePoint(sample));
    if (type === 'pointerup') {
      strokes.push(active);
      active = [];
    }
  }

  if (active.length > 0) {
    strokes.push(active);
  }
  return strokes;
}

const maybeIt = existsSync(LATEST_TRACE_PATH) ? it : it.skip;

describe('fitStrokeToCubicSpline latest trace local regression', () => {
  maybeIt('keeps S-like trace strokes at four anchors with only endpoint collapsed handles', () => {
    const raw = JSON.parse(readFileSync(LATEST_TRACE_PATH, 'utf8')) as unknown;
    const strokes = extractStrokes(extractTraceSamples(raw));

    for (const strokeIndex of [7, 8]) {
      const fit = fitStrokeToCubicSpline(strokes[strokeIndex]!, {
        maxAnchors: 8,
        minAnchorSpacingPx: 24,
        preferNearLoopEllipse: false,
      });

      expect(fit.path.closed).toBe(false);
      expect(fit.path.anchors.length).toBe(4);
      expect(fit.path.anchors.map((anchor) => anchor.role)).toEqual([
        'endpoint',
        'turn',
        'turn',
        'endpoint',
      ]);

      const first = fit.path.anchors[0]!;
      const second = fit.path.anchors[1]!;
      const third = fit.path.anchors[2]!;
      const last = fit.path.anchors[3]!;

      expect(Math.hypot(first.handleIn.x - first.x, first.handleIn.y - first.y)).toBeLessThan(0.01);
      expect(Math.hypot(first.handleOut.x - first.x, first.handleOut.y - first.y)).toBeLessThan(
        0.01
      );
      expect(Math.hypot(last.handleIn.x - last.x, last.handleIn.y - last.y)).toBeLessThan(0.01);
      expect(Math.hypot(last.handleOut.x - last.x, last.handleOut.y - last.y)).toBeLessThan(0.01);
      expect(
        Math.hypot(second.handleIn.x - second.x, second.handleIn.y - second.y)
      ).toBeGreaterThan(0.5);
      expect(
        Math.hypot(second.handleOut.x - second.x, second.handleOut.y - second.y)
      ).toBeGreaterThan(0.5);
      expect(Math.hypot(third.handleIn.x - third.x, third.handleIn.y - third.y)).toBeGreaterThan(
        0.5
      );
      expect(Math.hypot(third.handleOut.x - third.x, third.handleOut.y - third.y)).toBeGreaterThan(
        0.5
      );
    }
  });
});
