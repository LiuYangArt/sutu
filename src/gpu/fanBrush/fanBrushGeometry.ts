import type { FanBrushSettings, FanBrushStyle } from '@/stores/fanBrush';
import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import type { Rect } from '@/utils/strokeBuffer';

export const MAX_FAN_BRUSH_POINTS = 8192;
export const FAN_BRUSH_MIN_SAMPLE_DISTANCE = 1.5;

export interface FanBrushPoint {
  x: number;
  y: number;
  pressure: number;
  index: number;
}

export interface FanBrushVertex {
  x: number;
  y: number;
  u: number;
  v: number;
  pressure: number;
  stableIndex: number;
}

export interface FanBrushRenderSettings extends FanBrushSettings {
  color: string;
  strokeSeed: number;
  bristleWidth: FanBrushStyle['bristleWidth'];
  edgeFade: FanBrushStyle['edgeFade'];
  noiseFrequency: FanBrushStyle['noiseFrequency'];
  saturation: FanBrushStyle['saturation'];
  seedOffset: FanBrushStyle['seedOffset'];
  texture: FanBrushTextureDefinition;
}

export function shouldAppendFanBrushPoint(
  points: readonly FanBrushPoint[],
  point: Pick<FanBrushPoint, 'x' | 'y'>,
  minimumDistance = FAN_BRUSH_MIN_SAMPLE_DISTANCE
): boolean {
  if (points.length === 0) return true;
  const last = points[points.length - 1]!;
  return Math.hypot(point.x - last.x, point.y - last.y) >= minimumDistance;
}

export function compactFanBrushPoints(
  points: readonly FanBrushPoint[],
  maximumPoints = MAX_FAN_BRUSH_POINTS
): FanBrushPoint[] {
  if (points.length < maximumPoints) return [...points];
  const compacted = [points[0]!];
  for (let index = 1; index < points.length - 2; index += 2) {
    const first = points[index]!;
    const second = points[index + 1]!;
    const previous = compacted[compacted.length - 1]!;
    const following = points[index + 2]!;
    const firstDeviation = pointLineDistance(first, previous, following);
    const secondDeviation = pointLineDistance(second, previous, following);
    compacted.push(firstDeviation >= secondDeviation ? first : second);
  }
  const last = points[points.length - 1]!;
  if (compacted[compacted.length - 1] !== last) compacted.push(last);
  return compacted;
}

function pointLineDistance(point: FanBrushPoint, start: FanBrushPoint, end: FanBrushPoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared)
  );
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

export function buildFanBrushTriangles(points: readonly FanBrushPoint[]): FanBrushVertex[] {
  if (points.length < 3) return [];
  const center = points[0]!;
  const segmentCount = points.length - 2;
  const vertices: FanBrushVertex[] = [];
  for (let index = 1; index < points.length - 1; index += 1) {
    const a = points[index]!;
    const b = points[index + 1]!;
    vertices.push(
      {
        x: center.x,
        y: center.y,
        u: 0,
        v: 1,
        pressure: center.pressure,
        stableIndex: center.index,
      },
      {
        x: a.x,
        y: a.y,
        u: (index - 1) / segmentCount,
        v: 0,
        pressure: a.pressure,
        stableIndex: a.index,
      },
      { x: b.x, y: b.y, u: index / segmentCount, v: 0, pressure: b.pressure, stableIndex: b.index }
    );
  }
  return vertices;
}

export function computeFanBrushDirtyRect(
  points: readonly FanBrushPoint[],
  width: number,
  height: number,
  margin = 4
): Rect | null {
  if (points.length < 3) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return {
    left: Math.max(0, Math.floor(minX - margin)),
    top: Math.max(0, Math.floor(minY - margin)),
    right: Math.min(width, Math.ceil(maxX + margin)),
    bottom: Math.min(height, Math.ceil(maxY + margin)),
  };
}
