import type { SelectionPoint } from '@/stores/selection';

const HOLD_PATH_POINT_EPSILON = 0.01;

function isSamePoint(
  left: Pick<SelectionPoint, 'x' | 'y'>,
  right: Pick<SelectionPoint, 'x' | 'y'>
): boolean {
  return (
    Math.abs(left.x - right.x) <= HOLD_PATH_POINT_EPSILON &&
    Math.abs(left.y - right.y) <= HOLD_PATH_POINT_EPSILON
  );
}

interface BuildLassoHoldConversionPathParams {
  creationPoints: SelectionPoint[];
  pendingPolygonalPoint: SelectionPoint | null;
}

interface BuildActiveLassoHoldConversionPathParams {
  creationPoints: SelectionPoint[];
  altPressed: boolean;
  isMouseDown: boolean;
  isAltDragFreehand: boolean;
  polygonalDragStartPoint: SelectionPoint | null;
  lastPoint: SelectionPoint | null;
}

export function buildLassoHoldConversionPath({
  creationPoints,
  pendingPolygonalPoint,
}: BuildLassoHoldConversionPathParams): SelectionPoint[] {
  const path = creationPoints.map((point) => ({ ...point }));
  if (!pendingPolygonalPoint) {
    return path;
  }

  const nextPoint: SelectionPoint = {
    ...pendingPolygonalPoint,
    type: 'polygonal',
  };
  const lastPoint = path[path.length - 1] ?? null;
  if (lastPoint && isSamePoint(lastPoint, nextPoint)) {
    if (lastPoint.type !== 'polygonal') {
      path[path.length - 1] = nextPoint;
    }
    return path;
  }

  path.push(nextPoint);
  return path;
}

export function buildActiveLassoHoldConversionPath({
  creationPoints,
  altPressed,
  isMouseDown,
  isAltDragFreehand,
  polygonalDragStartPoint,
  lastPoint,
}: BuildActiveLassoHoldConversionPathParams): SelectionPoint[] {
  const pendingPolygonalPoint =
    altPressed && isMouseDown && !isAltDragFreehand ? (polygonalDragStartPoint ?? lastPoint) : null;
  return buildLassoHoldConversionPath({
    creationPoints,
    pendingPolygonalPoint,
  });
}
