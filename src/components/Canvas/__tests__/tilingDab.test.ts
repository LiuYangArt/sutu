import { describe, expect, it } from 'vitest';
import { computeTilingReplicaPositions } from '../tilingDab';

function sortPoints(points: Array<{ x: number; y: number }>): string[] {
  return points
    .map((point) => `${point.x.toFixed(3)},${point.y.toFixed(3)}`)
    .sort((a, b) => a.localeCompare(b));
}

describe('computeTilingReplicaPositions', () => {
  it('returns the original position when tiling is disabled', () => {
    const result = computeTilingReplicaPositions({
      x: 805,
      y: -5,
      radius: 12,
      width: 800,
      height: 600,
      enabled: false,
    });

    expect(result).toEqual([{ x: 805, y: -5 }]);
  });

  it('does not duplicate dabs away from boundaries', () => {
    const result = computeTilingReplicaPositions({
      x: 120,
      y: 200,
      radius: 10,
      width: 512,
      height: 512,
      enabled: true,
    });

    expect(result).toEqual([{ x: 120, y: 200 }]);
  });

  it('duplicates dabs on horizontal boundaries', () => {
    const left = computeTilingReplicaPositions({
      x: 4,
      y: 48,
      radius: 8,
      width: 100,
      height: 100,
      enabled: true,
    });
    const right = computeTilingReplicaPositions({
      x: 98,
      y: 48,
      radius: 6,
      width: 100,
      height: 100,
      enabled: true,
    });

    expect(sortPoints(left)).toEqual(
      sortPoints([
        { x: 4, y: 48 },
        { x: 104, y: 48 },
      ])
    );
    expect(sortPoints(right)).toEqual(
      sortPoints([
        { x: 98, y: 48 },
        { x: -2, y: 48 },
      ])
    );
  });

  it('duplicates dabs on vertical boundaries', () => {
    const top = computeTilingReplicaPositions({
      x: 48,
      y: 3,
      radius: 6,
      width: 100,
      height: 100,
      enabled: true,
    });
    const bottom = computeTilingReplicaPositions({
      x: 48,
      y: 97,
      radius: 6,
      width: 100,
      height: 100,
      enabled: true,
    });

    expect(sortPoints(top)).toEqual(
      sortPoints([
        { x: 48, y: 3 },
        { x: 48, y: 103 },
      ])
    );
    expect(sortPoints(bottom)).toEqual(
      sortPoints([
        { x: 48, y: 97 },
        { x: 48, y: -3 },
      ])
    );
  });

  it('duplicates corner dabs to all required quadrants', () => {
    const result = computeTilingReplicaPositions({
      x: 2,
      y: 1,
      radius: 6,
      width: 64,
      height: 64,
      enabled: true,
    });

    expect(sortPoints(result)).toEqual(
      sortPoints([
        { x: 2, y: 1 },
        { x: 66, y: 1 },
        { x: 2, y: 65 },
        { x: 66, y: 65 },
      ])
    );
  });

  it('uses modulo-normalized base coordinates for out-of-range input', () => {
    const result = computeTilingReplicaPositions({
      x: -3,
      y: 161,
      radius: 5,
      width: 100,
      height: 80,
      enabled: true,
    });

    expect(sortPoints(result)).toEqual(
      sortPoints([
        { x: 97, y: 1 },
        { x: -3, y: 1 },
        { x: 97, y: 81 },
        { x: -3, y: 81 },
      ])
    );
  });

  it('keeps panorama mode horizontal-only', () => {
    const top = computeTilingReplicaPositions({
      x: 48,
      y: 3,
      radius: 6,
      width: 100,
      height: 100,
      enabled: true,
      wrapMode: 'panoramaX',
    });
    const outsideTop = computeTilingReplicaPositions({
      x: 48,
      y: -3,
      radius: 6,
      width: 100,
      height: 100,
      enabled: true,
      wrapMode: 'panoramaX',
    });
    const left = computeTilingReplicaPositions({
      x: 4,
      y: 48,
      radius: 8,
      width: 100,
      height: 100,
      enabled: true,
      wrapMode: 'panoramaX',
    });

    expect(sortPoints(top)).toEqual(sortPoints([{ x: 48, y: 3 }]));
    expect(sortPoints(outsideTop)).toEqual(sortPoints([{ x: 48, y: -3 }]));
    expect(sortPoints(left)).toEqual(
      sortPoints([
        { x: 4, y: 48 },
        { x: 104, y: 48 },
      ])
    );
  });
});
