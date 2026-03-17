import type { BrushRenderConfig } from '../useBrushRenderer';
import type { SelectionPoint } from '@/stores/selection';
import { fitStrokeToCubicSpline } from './fitStrokeToCubicSpline';
import { applyClosedStateToEndpoints } from './useLastStrokeSplineSessionHelpers';
import { cloneSplinePath } from './splineTransformUtils';
import type {
  LastStrokeCapture,
  LastStrokeSplineSeed,
  SplineAnchor,
  SplinePathModel,
  StrokeCapturePoint,
} from './types';
import { exportSelectionPathFromSpline } from './lassoSplineContourExporter';

interface Vec2 {
  x: number;
  y: number;
}

interface CovarianceFrame {
  center: Vec2;
  axisU: Vec2;
  axisV: Vec2;
  radiusU: number;
  radiusV: number;
}

const ELLIPSE_ARC_KAPPA = (4 / 3) * Math.tan(Math.PI / 8);
const MIN_RADIUS_PX = 4;
const MIN_SELECTION_SAMPLE_SPACING_PX = 3;
const DEFAULT_SELECTION_SAMPLE_SPACING_PX = 5;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalize(vec: Vec2): Vec2 {
  const length = Math.hypot(vec.x, vec.y);
  if (length <= 1e-6) {
    return { x: 1, y: 0 };
  }
  return {
    x: vec.x / length,
    y: vec.y / length,
  };
}

function add(left: Vec2, right: Vec2): Vec2 {
  return {
    x: left.x + right.x,
    y: left.y + right.y,
  };
}

function scale(vec: Vec2, value: number): Vec2 {
  return {
    x: vec.x * value,
    y: vec.y * value,
  };
}

function computeProjectedBounds(
  points: Vec2[],
  center: Vec2,
  axis: Vec2
): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const projection = (point.x - center.x) * axis.x + (point.y - center.y) * axis.y;
    min = Math.min(min, projection);
    max = Math.max(max, projection);
  }
  return { min, max };
}

function resolveCovarianceFrame(points: Vec2[]): CovarianceFrame {
  const mean = points.reduce(
    (acc, point) => ({
      x: acc.x + point.x,
      y: acc.y + point.y,
    }),
    { x: 0, y: 0 }
  );
  mean.x /= points.length;
  mean.y /= points.length;

  let covXX = 0;
  let covXY = 0;
  let covYY = 0;
  for (const point of points) {
    const dx = point.x - mean.x;
    const dy = point.y - mean.y;
    covXX += dx * dx;
    covXY += dx * dy;
    covYY += dy * dy;
  }
  covXX /= points.length;
  covXY /= points.length;
  covYY /= points.length;

  const angle = 0.5 * Math.atan2(2 * covXY, covXX - covYY);
  let axisU = normalize({ x: Math.cos(angle), y: Math.sin(angle) });
  let axisV = normalize({ x: -axisU.y, y: axisU.x });
  let boundsU = computeProjectedBounds(points, mean, axisU);
  let boundsV = computeProjectedBounds(points, mean, axisV);

  if (!Number.isFinite(boundsU.min) || !Number.isFinite(boundsU.max)) {
    axisU = { x: 1, y: 0 };
    axisV = { x: 0, y: 1 };
    boundsU = computeProjectedBounds(points, mean, axisU);
    boundsV = computeProjectedBounds(points, mean, axisV);
  }

  const radiusU = Math.max(MIN_RADIUS_PX, (boundsU.max - boundsU.min) * 0.5);
  const radiusV = Math.max(MIN_RADIUS_PX, (boundsV.max - boundsV.min) * 0.5);
  const center = add(
    add(mean, scale(axisU, (boundsU.max + boundsU.min) * 0.5)),
    scale(axisV, (boundsV.max + boundsV.min) * 0.5)
  );

  return {
    center,
    axisU,
    axisV,
    radiusU,
    radiusV,
  };
}

function buildEllipseSpline(frame: CovarianceFrame, perfectCircle: boolean): SplinePathModel {
  const radiusU = perfectCircle ? Math.max(frame.radiusU, frame.radiusV) : frame.radiusU;
  const radiusV = perfectCircle ? Math.max(frame.radiusU, frame.radiusV) : frame.radiusV;
  const p0 = add(frame.center, scale(frame.axisU, radiusU));
  const p1 = add(frame.center, scale(frame.axisV, radiusV));
  const p2 = add(frame.center, scale(frame.axisU, -radiusU));
  const p3 = add(frame.center, scale(frame.axisV, -radiusV));
  const hu = ELLIPSE_ARC_KAPPA * radiusU;
  const hv = ELLIPSE_ARC_KAPPA * radiusV;

  return {
    closed: true,
    anchors: [
      {
        id: 'ellipse-anchor-0',
        x: p0.x,
        y: p0.y,
        handleIn: add(p0, scale(frame.axisV, -hv)),
        handleOut: add(p0, scale(frame.axisV, hv)),
        kind: 'smooth',
        role: 'turn',
      },
      {
        id: 'ellipse-anchor-1',
        x: p1.x,
        y: p1.y,
        handleIn: add(p1, scale(frame.axisU, hu)),
        handleOut: add(p1, scale(frame.axisU, -hu)),
        kind: 'smooth',
        role: 'turn',
      },
      {
        id: 'ellipse-anchor-2',
        x: p2.x,
        y: p2.y,
        handleIn: add(p2, scale(frame.axisV, hv)),
        handleOut: add(p2, scale(frame.axisV, -hv)),
        kind: 'smooth',
        role: 'turn',
      },
      {
        id: 'ellipse-anchor-3',
        x: p3.x,
        y: p3.y,
        handleIn: add(p3, scale(frame.axisU, -hu)),
        handleOut: add(p3, scale(frame.axisU, hu)),
        kind: 'smooth',
        role: 'turn',
      },
    ],
  };
}

function buildPolygonSpline(
  frame: CovarianceFrame,
  sides: number,
  regular: boolean
): SplinePathModel {
  const safeSides = clamp(Math.round(sides), 3, 32);
  const radius = Math.max(frame.radiusU, frame.radiusV);
  const radiusU = regular ? radius : frame.radiusU;
  const radiusV = regular ? radius : frame.radiusV;
  const anchors: SplineAnchor[] = [];

  for (let index = 0; index < safeSides; index += 1) {
    const theta = -Math.PI / 2 + (index / safeSides) * Math.PI * 2;
    const point = add(
      add(frame.center, scale(frame.axisU, Math.cos(theta) * radiusU)),
      scale(frame.axisV, Math.sin(theta) * radiusV)
    );
    anchors.push({
      id: `polygon-anchor-${index}`,
      x: point.x,
      y: point.y,
      handleIn: { ...point },
      handleOut: { ...point },
      kind: 'corner',
      role: 'turn',
    });
  }

  return {
    closed: true,
    anchors,
  };
}

function toVec2Path(path: SelectionPoint[]): Vec2[] {
  return path.map((point) => ({ x: point.x, y: point.y }));
}

function toStrokeLikePoints(path: SelectionPoint[]): StrokeCapturePoint[] {
  return path.map((point, index) => ({
    x: point.x,
    y: point.y,
    pressure: 1,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs: index * 12,
    source: 'pointerevent',
    phase: index === 0 ? 'down' : index === path.length - 1 ? 'up' : 'move',
  }));
}

export function clampPolygonSides(value: number): number {
  return clamp(Math.round(value), 3, 32);
}

export function fitClosedSelectionPathToSpline(path: SelectionPoint[]): SplinePathModel | null {
  const first = path[0];
  const last = path[path.length - 1];
  const normalizedPath =
    first && last && (Math.abs(first.x - last.x) > 0.001 || Math.abs(first.y - last.y) > 0.001)
      ? [...path, { ...first }]
      : path;
  const fit = fitStrokeToCubicSpline(toStrokeLikePoints(normalizedPath), {
    closed: true,
    preferNearLoopEllipse: false,
  });
  if (fit.path.anchors.length < 2) {
    return null;
  }
  return applyClosedStateToEndpoints(fit.path, true);
}

export function sampleSelectionPathFromSpline(
  path: SplinePathModel,
  spacingPx = DEFAULT_SELECTION_SAMPLE_SPACING_PX
): SelectionPoint[] {
  return exportSelectionPathFromSpline(path, Math.max(MIN_SELECTION_SAMPLE_SPACING_PX, spacingPx));
}

export function createEllipseSplineFromSelectionPath(
  path: SelectionPoint[],
  perfectCircle: boolean
): SplinePathModel | null {
  if (path.length < 3) return null;
  const frame = resolveCovarianceFrame(toVec2Path(path));
  return buildEllipseSpline(frame, perfectCircle);
}

export function createPolygonSplineFromSelectionPath(
  path: SelectionPoint[],
  sides: number,
  regular: boolean
): SplinePathModel | null {
  if (path.length < 3) return null;
  const frame = resolveCovarianceFrame(toVec2Path(path));
  return buildPolygonSpline(frame, sides, regular);
}

function createCapturePointsFromSelectionPath(
  path: SelectionPoint[],
  timestampStepMs: number
): StrokeCapturePoint[] {
  return path.map((point, index) => ({
    x: point.x,
    y: point.y,
    pressure: 1,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs: index * timestampStepMs,
    source: 'pointerevent',
    phase: index === 0 ? 'down' : index === path.length - 1 ? 'up' : 'move',
  }));
}

export function createStrokeCaptureFromSelectionSpline(args: {
  spline: SplinePathModel;
  brushSnapshot: BrushRenderConfig;
  layerId: string;
  pointerId?: number;
}): LastStrokeCapture {
  const sampledPath = sampleSelectionPathFromSpline(
    args.spline,
    Math.max(
      MIN_SELECTION_SAMPLE_SPACING_PX,
      Math.max(1, args.brushSnapshot.size) * Math.max(0.05, args.brushSnapshot.spacing)
    )
  );
  return {
    pointerId: args.pointerId ?? 0,
    layerId: args.layerId,
    tool: 'brush',
    brushSnapshot: {
      ...args.brushSnapshot,
    },
    points: createCapturePointsFromSelectionPath(sampledPath, 12),
  };
}

export function createStrokeSplineSeedFromSelectionSpline(args: {
  spline: SplinePathModel;
  brushSnapshot: BrushRenderConfig;
  layerId: string;
  pointerId?: number;
}): LastStrokeSplineSeed {
  return {
    capture: createStrokeCaptureFromSelectionSpline(args),
    regularSplinePath: cloneSplinePath(args.spline),
    circleSplinePath: null,
    canConvertToCircle: false,
    initialCircleMode: false,
  };
}
