import type { StrokeCapturePoint } from '../../splineStroke/types';

function createPoint(x: number, y: number, timestampMs: number): StrokeCapturePoint {
  return {
    x,
    y,
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs,
    source: 'pointerevent',
    phase: 'move',
  };
}

export function createCanonicalCArcPoints(sampleCount: number): StrokeCapturePoint[] {
  const count = Math.max(8, sampleCount);
  const points: StrokeCapturePoint[] = [];
  for (let index = 0; index <= count; index += 1) {
    const t = index / count;
    const x = 20 + t * 220;
    const y = 140 - Math.sin(t * Math.PI) * 96;
    points.push(createPoint(x, y, index * 8));
  }
  points[0]!.phase = 'down';
  points[points.length - 1]!.phase = 'up';
  return points;
}

export function createCanonicalSArcPoints(sampleCount: number): StrokeCapturePoint[] {
  const count = Math.max(16, sampleCount);
  const points: StrokeCapturePoint[] = [];
  for (let index = 0; index <= count; index += 1) {
    const t = index / count;
    const x = 20 + t * 360;
    const y = 140 + Math.sin(t * Math.PI * 2) * 82;
    points.push(createPoint(x, y, index * 8));
  }
  points[0]!.phase = 'down';
  points[points.length - 1]!.phase = 'up';
  return points;
}

export function createCanonicalTripleWavePoints(sampleCount: number): StrokeCapturePoint[] {
  const count = Math.max(24, sampleCount);
  const points: StrokeCapturePoint[] = [];
  for (let index = 0; index <= count; index += 1) {
    const t = index / count;
    const x = 20 + t * 420;
    const y = 180 + Math.sin(t * Math.PI * 3) * 86;
    points.push(createPoint(x, y, index * 8));
  }
  points[0]!.phase = 'down';
  points[points.length - 1]!.phase = 'up';
  return points;
}
