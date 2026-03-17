import { cloneSplinePath } from './splineTransformUtils';
import { cloneCapture } from './useLastStrokeSplineSessionHelpers';
import type { LastStrokeCapture, LastStrokeSplineSeed, SplinePathModel } from './types';

export interface PreparedStrokeSplineSeed {
  capture: LastStrokeCapture;
  activeSpline: SplinePathModel;
  regularSplinePath: SplinePathModel;
  circleSplinePath: SplinePathModel | null;
  isCircleMode: boolean;
  canConvertToCircle: boolean;
}

export function prepareStrokeSplineSeed(
  seed: LastStrokeSplineSeed
): PreparedStrokeSplineSeed | null {
  const capture = cloneCapture(seed.capture);
  const regularSplinePath = cloneSplinePath(seed.regularSplinePath);
  if (regularSplinePath.anchors.length < 2) {
    return null;
  }

  const circleSplinePath =
    seed.circleSplinePath && seed.circleSplinePath.anchors.length >= 2
      ? cloneSplinePath(seed.circleSplinePath)
      : null;
  const canConvertToCircle = Boolean(seed.canConvertToCircle && circleSplinePath);
  const isCircleMode = Boolean(seed.initialCircleMode && canConvertToCircle);

  return {
    capture,
    activeSpline: isCircleMode ? (circleSplinePath ?? regularSplinePath) : regularSplinePath,
    regularSplinePath,
    circleSplinePath,
    isCircleMode,
    canConvertToCircle,
  };
}
