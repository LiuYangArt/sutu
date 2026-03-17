import type { ToolType } from '@/stores/tool';
import type { BrushRenderConfig } from '../useBrushRenderer';

export type StrokeCaptureSource = 'wintab' | 'macnative' | 'pointerevent';
export type StrokeCapturePhase = 'down' | 'move' | 'up' | 'hover';
export type StrokeCaptureTool = Extract<ToolType, 'brush' | 'eraser'>;

export interface StrokeCapturePoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: StrokeCaptureSource;
  phase: StrokeCapturePhase;
  physicalXPx?: number;
  physicalYPx?: number;
}

export interface LastStrokeCapture {
  pointerId: number;
  layerId: string;
  tool: StrokeCaptureTool;
  brushSnapshot: BrushRenderConfig;
  points: StrokeCapturePoint[];
}

export interface LastStrokeSplineSeed {
  capture: LastStrokeCapture;
  regularSplinePath: SplinePathModel;
  circleSplinePath?: SplinePathModel | null;
  canConvertToCircle?: boolean;
  initialCircleMode?: boolean;
}

export interface SplineHandlePoint {
  x: number;
  y: number;
}

export type SplineAnchorKind = 'smooth' | 'corner';
export type SplineAnchorRole = 'endpoint' | 'turn' | 'support';

export interface SplineAnchor {
  id: string;
  x: number;
  y: number;
  handleIn: SplineHandlePoint;
  handleOut: SplineHandlePoint;
  kind: SplineAnchorKind;
  role: SplineAnchorRole;
}

export interface SplinePathModel {
  anchors: SplineAnchor[];
  closed: boolean;
}

export interface SplineFrameBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  inflateBy: number;
}

export interface SplineFitResult {
  path: SplinePathModel;
  autoClosed: boolean;
  canConvertToCircle: boolean;
  convertedToCircle: boolean;
  originalPointCount: number;
  simplifiedPointCount: number;
  resampledPointCount: number;
  smoothedPointCount: number;
  anchorCount: number;
  maxFitErrorPx: number;
  meanFitErrorPx: number;
  softBudgetExceeded: boolean;
}

export interface SplinePressureSample {
  s: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
}

export interface SplinePressureCurve {
  samples: SplinePressureSample[];
}

export interface SyntheticStrokePoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
}

export type SplineDragHandleSide = 'in' | 'out';

export type SplineTransformCorner = 'tl' | 'tr' | 'br' | 'bl';
