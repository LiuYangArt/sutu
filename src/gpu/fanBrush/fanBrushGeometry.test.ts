import { describe, expect, it } from 'vitest';
import {
  buildFanBrushTriangles,
  compactFanBrushPoints,
  computeFanBrushDirtyRect,
  MAX_FAN_BRUSH_POINTS,
  shouldAppendFanBrushPoint,
} from './fanBrushGeometry';

describe('fan brush geometry', () => {
  const points = [
    { x: 10.2, y: 20.8, pressure: 0.5, index: 0 },
    { x: 20, y: 20, pressure: 0.6, index: 1 },
    { x: 22, y: 30, pressure: 0.7, index: 2 },
    { x: 12, y: 34.1, pressure: 0.8, index: 3 },
  ];
  it('builds a triangle list with the fixed center', () => {
    const vertices = buildFanBrushTriangles(points);
    expect(vertices).toHaveLength(6);
    expect(vertices[0]).toMatchObject({ x: 10.2, y: 20.8, stableIndex: 0 });
    expect(vertices[3]).toMatchObject({ x: 10.2, y: 20.8, stableIndex: 0 });
    expect(vertices[0]).toMatchObject({ u: 0, v: 1 });
    expect(vertices[5]).toMatchObject({ x: 12, y: 34.1, u: 1, v: 0 });
  });
  it('keeps radial fade coordinates independent of stroke length', () => {
    const shortStroke = buildFanBrushTriangles(points.slice(0, 3));
    const longStroke = buildFanBrushTriangles([
      ...points,
      { x: 120, y: 80, pressure: 1, index: 4 },
    ]);
    expect(shortStroke[0]?.v).toBe(1);
    expect(shortStroke[1]?.v).toBe(0);
    expect(longStroke[0]?.v).toBe(1);
    expect(longStroke[longStroke.length - 1]?.v).toBe(0);
  });
  it('computes a padded and clamped dirty rectangle', () => {
    expect(computeFanBrushDirtyRect(points, 24, 36, 4)).toEqual({
      left: 6,
      top: 16,
      right: 24,
      bottom: 36,
    });
  });
  it('filters dense points', () => {
    expect(shouldAppendFanBrushPoint(points.slice(0, 1), { x: 10.5, y: 21 })).toBe(false);
    expect(shouldAppendFanBrushPoint(points.slice(0, 1), { x: 13, y: 24 })).toBe(true);
  });
  it('compacts old samples at the cap while preserving the anchor and latest point', () => {
    const capped = Array.from({ length: MAX_FAN_BRUSH_POINTS }, (_, index) => ({
      x: index * 2,
      y: 0,
      pressure: 1,
      index,
    }));
    const compacted = compactFanBrushPoints(capped);
    expect(compacted.length).toBeLessThan(MAX_FAN_BRUSH_POINTS);
    expect(compacted[0]).toBe(capped[0]);
    expect(compacted[compacted.length - 1]).toBe(capped[capped.length - 1]);
    expect(shouldAppendFanBrushPoint(compacted, { x: 2048, y: 0 })).toBe(true);
  });
  it('keeps long ordinary strokes intact well beyond the previous limit', () => {
    const longStroke = Array.from({ length: 4096 }, (_, index) => ({
      x: index,
      y: Math.sin(index / 20) * 100,
      pressure: 1,
      index,
    }));
    expect(compactFanBrushPoints(longStroke)).toHaveLength(longStroke.length);
  });
  it('preserves the sharper point from each pair when an extreme stroke must be compacted', () => {
    const capped = Array.from({ length: MAX_FAN_BRUSH_POINTS }, (_, index) => ({
      x: index,
      y: index === 2 ? 100 : 0,
      pressure: 1,
      index,
    }));
    const compacted = compactFanBrushPoints(capped);
    expect(compacted).toContain(capped[2]);
    expect(compacted[0]).toBe(capped[0]);
    expect(compacted[compacted.length - 1]).toBe(capped[capped.length - 1]);
  });
});
