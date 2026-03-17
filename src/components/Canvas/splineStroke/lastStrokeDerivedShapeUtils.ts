import type { SelectionPoint } from '@/stores/selection';
import {
  clampPolygonSides,
  createEllipseSplineFromSelectionPath,
  createPolygonSplineFromSelectionPath,
  sampleSelectionPathFromSpline,
} from './lassoSplineUtils';
import type { LastStrokeCapture, SplinePathModel } from './types';

export type StrokeSplineMode = 'regular' | 'circle' | 'polygon';

export const DEFAULT_STROKE_POLYGON_SIDES = 6;

export function createSelectionPathFromCapture(capture: LastStrokeCapture): SelectionPoint[] {
  return capture.points.map((point) => ({
    x: point.x,
    y: point.y,
  }));
}

export function createSelectionPathFromSpline(path: SplinePathModel): SelectionPoint[] {
  return sampleSelectionPathFromSpline(path);
}

export function createCircleSplineFromStrokeSource(
  sourcePath: SelectionPoint[],
  perfectCircle: boolean
): SplinePathModel | null {
  return createEllipseSplineFromSelectionPath(sourcePath, perfectCircle);
}

export function createPolygonSplineFromStrokeSource(
  sourcePath: SelectionPoint[],
  sides: number,
  regular: boolean
): SplinePathModel | null {
  return createPolygonSplineFromSelectionPath(sourcePath, clampPolygonSides(sides), regular);
}
