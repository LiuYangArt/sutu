import { resolveSplineFrameBounds } from './splineTransformUtils';
import { cloneSplinePath } from './splineTransformUtils';
import {
  createSelectionPathFromCapture,
  createSelectionPathFromSpline,
  DEFAULT_STROKE_POLYGON_SIDES,
  type StrokeSplineMode,
} from './lastStrokeDerivedShapeUtils';
import type {
  LastStrokeCapture,
  SplineFrameBounds,
  SplinePathModel,
  SplinePressureCurve,
  SyntheticStrokePoint,
} from './types';
import type { BrushRenderConfig } from '../useBrushRenderer';

export type SessionStatus = 'idle' | 'editing' | 'applying';

export interface LastStrokeSplineSessionState {
  status: SessionStatus;
  capture: LastStrokeCapture | null;
  spline: SplinePathModel | null;
  splineMode: StrokeSplineMode;
  regularSplinePath: SplinePathModel | null;
  circleSplinePath: SplinePathModel | null;
  polygonSplinePath: SplinePathModel | null;
  isCircleMode: boolean;
  isPolygonMode: boolean;
  canConvertToCircle: boolean;
  polygonSides: number;
  polygonRegular: boolean;
  pressureCurve: SplinePressureCurve | null;
  renderBrushSnapshot: BrushRenderConfig | null;
  frameBounds: SplineFrameBounds | null;
  sampledPreviewPoints: SyntheticStrokePoint[];
}

export interface LastStrokeSplineHistorySnapshot {
  spline: SplinePathModel;
  splineMode: StrokeSplineMode;
  polygonSides: number;
  polygonRegular: boolean;
}

export const IDLE_LAST_STROKE_SPLINE_SESSION_STATE: LastStrokeSplineSessionState = {
  status: 'idle',
  capture: null,
  spline: null,
  splineMode: 'regular',
  regularSplinePath: null,
  circleSplinePath: null,
  polygonSplinePath: null,
  isCircleMode: false,
  isPolygonMode: false,
  canConvertToCircle: false,
  polygonSides: DEFAULT_STROKE_POLYGON_SIDES,
  polygonRegular: false,
  pressureCurve: null,
  renderBrushSnapshot: null,
  frameBounds: null,
  sampledPreviewPoints: [],
};

export function deriveLastStrokeSplineSessionState(
  nextState: LastStrokeSplineSessionState
): LastStrokeSplineSessionState {
  if (nextState.status === 'idle' || !nextState.spline) {
    if (nextState.renderBrushSnapshot === null && nextState.frameBounds === null) {
      return nextState;
    }
    return {
      ...nextState,
      renderBrushSnapshot: nextState.renderBrushSnapshot ?? null,
      frameBounds: null,
    };
  }

  const renderBrushSnapshot =
    nextState.renderBrushSnapshot ?? nextState.capture?.brushSnapshot ?? null;
  const frameBounds = resolveSplineFrameBounds(nextState.spline, renderBrushSnapshot?.size ?? 0);
  return {
    ...nextState,
    renderBrushSnapshot,
    frameBounds,
  };
}

export function syncLastStrokeActiveSplineCaches(
  session: LastStrokeSplineSessionState,
  nextSpline: SplinePathModel
): LastStrokeSplineSessionState {
  if (session.splineMode === 'circle') {
    return {
      ...session,
      spline: nextSpline,
      circleSplinePath: cloneSplinePath(nextSpline),
    };
  }
  if (session.splineMode === 'polygon') {
    return {
      ...session,
      spline: nextSpline,
      polygonSplinePath: cloneSplinePath(nextSpline),
    };
  }
  return {
    ...session,
    spline: nextSpline,
    regularSplinePath: cloneSplinePath(nextSpline),
  };
}

export function createLastStrokeHistorySnapshot(
  path: SplinePathModel,
  session: Pick<LastStrokeSplineSessionState, 'splineMode' | 'polygonSides' | 'polygonRegular'>
): LastStrokeSplineHistorySnapshot {
  return {
    spline: cloneSplinePath(path),
    splineMode: session.splineMode,
    polygonSides: session.polygonSides,
    polygonRegular: session.polygonRegular,
  };
}

export function restoreLastStrokeHistorySnapshot(
  session: LastStrokeSplineSessionState,
  snapshot: LastStrokeSplineHistorySnapshot
): LastStrokeSplineSessionState {
  const nextSpline = cloneSplinePath(snapshot.spline);
  const nextState: LastStrokeSplineSessionState = {
    ...session,
    spline: nextSpline,
    splineMode: snapshot.splineMode,
    isCircleMode: snapshot.splineMode === 'circle',
    isPolygonMode: snapshot.splineMode === 'polygon',
    polygonSides: snapshot.polygonSides,
    polygonRegular: snapshot.polygonRegular,
  };
  return syncLastStrokeActiveSplineCaches(nextState, nextSpline);
}

export function deriveLastStrokeShapeSourcePath(session: LastStrokeSplineSessionState) {
  if (session.spline && session.spline.anchors.length >= 2) {
    return createSelectionPathFromSpline(session.spline);
  }
  if (session.capture) {
    return createSelectionPathFromCapture(session.capture);
  }
  return [];
}
