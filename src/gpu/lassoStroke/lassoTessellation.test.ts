import { describe, expect, it } from 'vitest';
import {
  cleanLassoStrokePoints,
  computeLassoRandomOffset,
  computeLassoTextureDirection,
  refineDelaunay,
  tessellateLassoStroke,
  type LassoTextureVertex,
} from './lassoTessellation';

function triangleArea(vertices: readonly LassoTextureVertex[]): number {
  let area = 0;
  for (let index = 0; index < vertices.length; index += 3) {
    const a = vertices[index]!;
    const b = vertices[index + 1]!;
    const c = vertices[index + 2]!;
    area += Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
  }
  return area;
}

describe('lasso tessellation', () => {
  it('cleans non-finite and consecutive duplicate points', () => {
    expect(
      cleanLassoStrokePoints([
        { x: 0, y: 0, pressure: 0.2, index: 4 },
        { x: Number.NaN, y: 1 },
        { x: 0, y: 0, pressure: 0.9 },
        { x: 10, y: 0, pressure: Number.NaN },
      ])
    ).toEqual([
      { x: 0, y: 0, pressure: 0.2, index: 4 },
      { x: 10, y: 0, pressure: 1, index: 3 },
    ]);
  });

  it('tessellates convex and concave contours with expected area and bounds', () => {
    const square = tessellateLassoStroke(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ],
      { size: 10 }
    );
    expect(square.vertices).toHaveLength(6);
    expect(triangleArea(square.vertices)).toBeCloseTo(100, 8);
    expect(square.bounds).toEqual({ left: 0, top: 0, right: 10, bottom: 10 });

    const concave = tessellateLassoStroke(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 5, y: 5 },
        { x: 0, y: 10 },
      ],
      { size: 10 }
    );
    expect(triangleArea(concave.vertices)).toBeCloseTo(75, 8);
  });

  it('uses NONZERO tessellation for self-intersection and interpolates combine attributes', () => {
    const bowTie = tessellateLassoStroke(
      [
        { x: 0, y: 0, pressure: 0, index: 0 },
        { x: 10, y: 10, pressure: 1, index: 10 },
        { x: 0, y: 10, pressure: 0, index: 20 },
        { x: 10, y: 0, pressure: 1, index: 30 },
      ],
      { size: 10 }
    );
    expect(triangleArea(bowTie.vertices)).toBeCloseTo(50, 8);
    const intersections = bowTie.vertices.filter((vertex) => vertex.x === 5 && vertex.y === 5);
    expect(intersections.length).toBeGreaterThan(0);
    expect(intersections[0]!.pressure).toBeCloseTo(0.5, 8);
    expect(intersections[0]!.pointIndex).toBeCloseTo(15, 8);
  });

  it('matches HeavyPaint last-five-point direction and endpoint-anchored UV', () => {
    const points = [
      { x: -100, y: -100 },
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 10 },
      { x: 20, y: 20 },
    ];
    const expected = Math.SQRT1_2;
    const direction = computeLassoTextureDirection(points);
    expect(direction[0]).toBeCloseTo(expected, 12);
    expect(direction[1]).toBeCloseTo(expected, 12);
    const mesh = tessellateLassoStroke(points, { size: 2, subd: 1 });
    const endpoint = mesh.vertices.find((vertex) => vertex.x === 20 && vertex.y === 20);
    expect(endpoint?.u).toBeCloseTo(0.5, 12);
    expect(endpoint?.v).toBeCloseTo(0.5, 12);
  });

  it('matches HeavyPaint coordinate-count random offsets', () => {
    expect(computeLassoRandomOffset(1234, 9, 8, 12)).toEqual([
      0.5375990665106656, 0.7149593526296485,
    ]);
    expect(computeLassoRandomOffset(0, 9, 8, 14)).not.toEqual(
      computeLassoRandomOffset(0, 9, 8, 12)
    );
  });

  it('refines triangles while preserving attributes', () => {
    const source = [0, 0, 0, 0, 4, 0, 1, 10, 3, 3, 2, 20, 0, 0, 0, 0, 3, 3, 2, 20, 0, 2, 3, 30];
    const refined = refineDelaunay(source, 4);
    expect(refined).toHaveLength(source.length);
    const tuples = Array.from({ length: refined.length / 4 }, (_, index) =>
      refined.slice(index * 4, index * 4 + 4)
    );
    expect(tuples).toEqual(
      expect.arrayContaining([
        [0, 0, 0, 0],
        [4, 0, 1, 10],
        [3, 3, 2, 20],
        [0, 2, 3, 30],
      ])
    );
  });

  it('returns an empty mesh for a short contour', () => {
    expect(
      tessellateLassoStroke(
        [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
        { size: 10 }
      )
    ).toMatchObject({
      vertices: [],
      bounds: null,
    });
  });
});
