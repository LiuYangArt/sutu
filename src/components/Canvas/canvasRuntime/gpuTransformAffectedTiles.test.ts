import { describe, expect, it } from 'vitest';
import { unionGpuTransformAffectedTiles } from './gpuTransformAffectedTiles';

describe('unionGpuTransformAffectedTiles', () => {
  it('returns base-only, rendered-only, and overlapping tiles in stable order', () => {
    expect(
      unionGpuTransformAffectedTiles(
        [
          { x: 1, y: 0 },
          { x: 0, y: 0 },
          { x: 1, y: 0 },
        ],
        [
          { x: 2, y: 0 },
          { x: 0, y: 0 },
          { x: 2, y: 0 },
        ]
      )
    ).toEqual([
      { x: 1, y: 0 },
      { x: 0, y: 0 },
      { x: 2, y: 0 },
    ]);
  });

  it('does not mutate either input array', () => {
    const baseSyncedTiles = [{ x: 1, y: 2 }];
    const renderedTiles = [{ x: 3, y: 4 }];

    const affectedTiles = unionGpuTransformAffectedTiles(baseSyncedTiles, renderedTiles);

    expect(affectedTiles).toEqual([
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ]);
    expect(baseSyncedTiles).toEqual([{ x: 1, y: 2 }]);
    expect(renderedTiles).toEqual([{ x: 3, y: 4 }]);
  });

  it('returns an empty array when both tile sets are empty', () => {
    expect(unionGpuTransformAffectedTiles([], [])).toEqual([]);
  });
});
