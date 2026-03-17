import { describe, expect, it } from 'vitest';
import type { SelectionPoint } from '@/stores/selection';
import { fitClosedSelectionPathToSemanticSpline } from './lassoSplineAnchorSemantics';

const MIXED_PATH: SelectionPoint[] = [
  { x: 20, y: 80, type: 'freehand' },
  { x: 10, y: 50, type: 'freehand' },
  { x: 18, y: 20, type: 'freehand' },
  { x: 46, y: 10, type: 'freehand' },
  { x: 76, y: 10, type: 'freehand' },
  { x: 100, y: 20, type: 'freehand' },
  { x: 112, y: 44, type: 'polygonal' },
  { x: 190, y: 30, type: 'polygonal' },
  { x: 124, y: 110, type: 'polygonal' },
];

describe('fitClosedSelectionPathToSemanticSpline', () => {
  it('preserves all polygonal source points as corner anchors in mixed lasso paths', () => {
    const spline = fitClosedSelectionPathToSemanticSpline(MIXED_PATH);

    expect(spline).not.toBeNull();
    const corners = spline!.anchors.filter((anchor) => anchor.kind === 'corner');
    expect(corners).toHaveLength(3);

    for (const source of MIXED_PATH.filter((point) => point.type === 'polygonal')) {
      expect(
        corners.some(
          (anchor) => Math.abs(anchor.x - source.x) < 0.001 && Math.abs(anchor.y - source.y) < 0.001
        )
      ).toBe(true);
    }
  });

  it('keeps a polygonal corner when Alt switch injects a duplicate point at the same position', () => {
    const altSwitchPath: SelectionPoint[] = [
      { x: 20, y: 80, type: 'freehand' },
      { x: 10, y: 50, type: 'freehand' },
      { x: 18, y: 20, type: 'freehand' },
      { x: 46, y: 10, type: 'freehand' },
      { x: 76, y: 10, type: 'freehand' },
      { x: 100, y: 20, type: 'freehand' },
      { x: 112, y: 44, type: 'freehand' },
      { x: 112, y: 44, type: 'polygonal' },
      { x: 190, y: 30, type: 'polygonal' },
      { x: 124, y: 110, type: 'polygonal' },
    ];

    const spline = fitClosedSelectionPathToSemanticSpline(altSwitchPath);

    expect(spline).not.toBeNull();
    expect(
      spline!.anchors.some(
        (anchor) =>
          anchor.kind === 'corner' &&
          Math.abs(anchor.x - 112) < 0.001 &&
          Math.abs(anchor.y - 44) < 0.001
      )
    ).toBe(true);
  });
});
