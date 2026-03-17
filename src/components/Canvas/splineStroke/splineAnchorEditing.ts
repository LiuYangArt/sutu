import { applyClosedStateToEndpoints } from './useLastStrokeSplineSessionHelpers';
import { cloneSplinePath } from './splineTransformUtils';
import type { SplinePathModel } from './types';

function getMinimumAnchorCount(path: SplinePathModel): number {
  return path.closed ? 3 : 2;
}

export function canDeleteSplineAnchor(path: SplinePathModel): boolean {
  return path.anchors.length > getMinimumAnchorCount(path);
}

export function deleteSplineAnchor(
  path: SplinePathModel,
  anchorId: string
): SplinePathModel | null {
  if (!canDeleteSplineAnchor(path)) {
    return null;
  }
  const index = path.anchors.findIndex((anchor) => anchor.id === anchorId);
  if (index < 0) {
    return null;
  }
  const nextPath = cloneSplinePath(path);
  nextPath.anchors.splice(index, 1);
  if (nextPath.anchors.length < getMinimumAnchorCount(nextPath)) {
    return null;
  }
  return applyClosedStateToEndpoints(nextPath, nextPath.closed);
}
