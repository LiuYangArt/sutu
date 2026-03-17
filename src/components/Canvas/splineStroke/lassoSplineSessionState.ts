import type { SelectionPoint } from '@/stores/selection';
import { computeSplineGeometryBounds } from './splineTransformUtils';
import type { SplineFrameBounds, SplinePathModel } from './types';

export type SessionStatus = 'idle' | 'editing' | 'applying';

export interface LassoSplineSessionState {
  status: SessionStatus;
  sourcePath: SelectionPoint[] | null;
  previewPath: SelectionPoint[];
  spline: SplinePathModel | null;
  frameBounds: SplineFrameBounds | null;
  polygonSides: number;
  polygonRegular: boolean;
}

export const IDLE_LASSO_SPLINE_SESSION_STATE: LassoSplineSessionState = {
  status: 'idle',
  sourcePath: null,
  previewPath: [],
  spline: null,
  frameBounds: null,
  polygonSides: 6,
  polygonRegular: false,
};

export function cloneSelectionPath(path: SelectionPoint[]): SelectionPoint[] {
  return path.map((point) => ({ ...point }));
}

export function deriveLassoSplineSessionState(
  nextState: LassoSplineSessionState
): LassoSplineSessionState {
  if (nextState.status === 'idle' || !nextState.spline) {
    return {
      ...nextState,
      frameBounds: null,
    };
  }
  return {
    ...nextState,
    frameBounds: computeSplineGeometryBounds(nextState.spline),
  };
}
