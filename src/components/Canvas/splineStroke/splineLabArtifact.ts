import type { StrokeCaptureData, StrokeCaptureSample } from '@/test/StrokeCapture';
import { DEFAULT_CLOSE_THRESHOLD_PX, fitStrokeToCubicSpline } from './fitStrokeToCubicSpline';
import { sampleSplineStroke } from './sampleSplineStroke';
import { buildSplinePressureCurve } from './splinePressureCurve';
import type {
  SplineFitResult,
  SplinePressureCurve,
  StrokeCapturePoint,
  SyntheticStrokePoint,
} from './types';

const DEFAULT_PREVIEW_MAX_SAMPLES = 1200;
const DEFAULT_ANALYSIS_MAX_SAMPLES = 2048;
const DEFAULT_ANALYSIS_SAMPLE_BRUSH = {
  size: 1,
  spacing: 0.02,
} as const;
const HANDLE_COLLAPSE_EPSILON_PX = 1e-3;

type PointerPhase = StrokeCapturePoint['phase'];

interface SplineLabSequence {
  pointerId: number | null;
  index: number;
  samples: StrokeCaptureSample[];
  pathLengthPx: number;
}

export type SplineLabStorageSource = 'appconfig' | 'localstorage';

export interface SplineLabBrushSnapshot {
  currentTool: string | null;
  color: string | null;
  size: number;
  flow: number;
  opacity: number;
  hardness: number;
  spacing: number;
  pressureCurve: string | null;
  pressureSizeEnabled: boolean;
  pressureFlowEnabled: boolean;
  pressureOpacityEnabled: boolean;
}

export interface SplineLabDiagnostics {
  captureSampleCount: number;
  strokeCountInCapture: number;
  analyzedStrokeCount?: number;
  selectedStrokeIndex: number;
  selectedPointerId: number | null;
  selectedStrokeSampleCount: number;
  selectedStrokePathLengthPx: number;
  anchorCount: number;
  endpointCount: number;
  turnCount: number;
  supportCount: number;
  collapsedHandleAnchorCount: number;
  collapsedHandleNonEndpointCount: number;
  collapsedHandleAnchorIds: string[];
  autoClosed: boolean;
  resampledPointCount: number;
  smoothedPointCount: number;
  maxFitErrorPx: number;
  meanFitErrorPx: number;
  softBudgetExceeded: boolean;
  maxDistancePx: number;
  meanDistancePx: number;
  rmsDistancePx: number;
  totalCollapsedHandleNonEndpointCount?: number;
  worstStrokeIndex?: number | null;
  worstMaxDistancePx?: number;
  meanRmsDistancePx?: number;
}

export interface SplineLabArtifact {
  version: 1;
  createdAt: string;
  algorithm: {
    fit: 'fitStrokeToCubicSpline';
    closeThresholdPx: number;
    previewMaxSamples: number;
    analysisMaxSamples: number;
  };
  capture: StrokeCaptureData;
  brushSnapshot: SplineLabBrushSnapshot;
  selectedStroke: {
    pointerId: number | null;
    index: number;
    pointCount: number;
    pathLengthPx: number;
    points: StrokeCapturePoint[];
  };
  fit: SplineFitResult;
  pressureCurve: SplinePressureCurve;
  sampledPreviewPoints: SyntheticStrokePoint[];
  analysisSampledPoints: SyntheticStrokePoint[];
  diagnostics: SplineLabDiagnostics;
}

export interface SplineLabSaveResult {
  ok: boolean;
  path: string;
  latestPath: string;
  historyPath?: string;
  name: string;
  source: SplineLabStorageSource;
  error?: string;
  diagnostics?: Pick<
    SplineLabDiagnostics,
    | 'selectedStrokeSampleCount'
    | 'anchorCount'
    | 'resampledPointCount'
    | 'maxFitErrorPx'
    | 'meanFitErrorPx'
    | 'collapsedHandleNonEndpointCount'
    | 'maxDistancePx'
    | 'rmsDistancePx'
  > &
    Partial<
      Pick<
        SplineLabDiagnostics,
        | 'strokeCountInCapture'
        | 'totalCollapsedHandleNonEndpointCount'
        | 'worstStrokeIndex'
        | 'worstMaxDistancePx'
        | 'meanRmsDistancePx'
      > & { analyzedStrokeCount: number }
    >;
}

export interface SplineLabLoadResult {
  artifact: SplineLabArtifact;
  path: string;
  name: string;
  source: SplineLabStorageSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function distance2D(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function computePathLengthFromSamples(samples: StrokeCaptureSample[]): number {
  if (samples.length <= 1) return 0;
  let total = 0;
  for (let index = 1; index < samples.length; index += 1) {
    total += distance2D(samples[index - 1]!, samples[index]!);
  }
  return total;
}

function resolvePointPhase(type: StrokeCaptureSample['type']): PointerPhase {
  if (type === 'pointerdown') return 'down';
  if (type === 'pointermove') return 'move';
  return 'up';
}

function mapSampleToStrokePoint(sample: StrokeCaptureSample): StrokeCapturePoint {
  return {
    x: sample.x,
    y: sample.y,
    pressure: clamp01(sample.pressure),
    tiltX: asFiniteNumber(sample.tiltX, 0),
    tiltY: asFiniteNumber(sample.tiltY, 0),
    rotation: 0,
    timestampMs: Math.max(0, asFiniteNumber(sample.timeMs, 0)),
    source: 'pointerevent',
    phase: resolvePointPhase(sample.type),
  };
}

function createSequence(
  index: number,
  pointerId: number | null,
  samples: StrokeCaptureSample[]
): SplineLabSequence {
  return {
    pointerId,
    index,
    samples: samples.slice(),
    pathLengthPx: computePathLengthFromSamples(samples),
  };
}

function extractStrokeSequences(samples: StrokeCaptureSample[]): SplineLabSequence[] {
  const activeByPointerId = new Map<number, StrokeCaptureSample[]>();
  const sequences: SplineLabSequence[] = [];
  let sequenceIndex = 0;

  for (const sample of samples) {
    const pointerId = Number.isInteger(sample.pointerId) ? sample.pointerId : -1;
    if (sample.type === 'pointerdown') {
      const previous = activeByPointerId.get(pointerId);
      if (previous && previous.length > 0) {
        sequences.push(createSequence(sequenceIndex, pointerId >= 0 ? pointerId : null, previous));
        sequenceIndex += 1;
      }
      activeByPointerId.set(pointerId, [sample]);
      continue;
    }

    const active = activeByPointerId.get(pointerId);
    if (!active) {
      continue;
    }

    active.push(sample);
    if (sample.type === 'pointerup' || sample.type === 'pointercancel') {
      sequences.push(createSequence(sequenceIndex, pointerId >= 0 ? pointerId : null, active));
      activeByPointerId.delete(pointerId);
      sequenceIndex += 1;
    }
  }

  for (const [pointerId, active] of activeByPointerId.entries()) {
    if (active.length <= 0) continue;
    sequences.push(createSequence(sequenceIndex, pointerId >= 0 ? pointerId : null, active));
    sequenceIndex += 1;
  }

  if (sequences.length > 0) {
    return sequences;
  }

  const fallback = samples.filter(
    (sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y)
  );
  if (fallback.length <= 0) {
    return [];
  }
  return [
    createSequence(
      0,
      Number.isInteger(fallback[0]!.pointerId) ? fallback[0]!.pointerId : null,
      fallback
    ),
  ];
}

function selectPrimarySequence(samples: StrokeCaptureSample[]): SplineLabSequence | null {
  const sequences = extractStrokeSequences(samples);
  if (sequences.length <= 0) {
    return null;
  }
  return sequences.slice().sort((left, right) => {
    if (right.pathLengthPx !== left.pathLengthPx) {
      return right.pathLengthPx - left.pathLengthPx;
    }
    if (right.samples.length !== left.samples.length) {
      return right.samples.length - left.samples.length;
    }
    return left.index - right.index;
  })[0]!;
}

function buildNormalizedArcLength(points: Array<{ x: number; y: number }>): number[] {
  if (points.length === 0) return [];
  if (points.length === 1) return [0];

  const cumulative: number[] = [0];
  for (let index = 1; index < points.length; index += 1) {
    cumulative.push(cumulative[index - 1]! + distance2D(points[index - 1]!, points[index]!));
  }
  const total = cumulative[cumulative.length - 1]!;
  if (total <= 1e-6) {
    return points.map((_, index) => index / Math.max(1, points.length - 1));
  }
  return cumulative.map((value) => value / total);
}

function computeDistanceMetrics(
  sourcePoints: StrokeCapturePoint[],
  sampledPoints: SyntheticStrokePoint[]
): Pick<SplineLabDiagnostics, 'maxDistancePx' | 'meanDistancePx' | 'rmsDistancePx'> {
  if (sourcePoints.length <= 0 || sampledPoints.length <= 0) {
    return {
      maxDistancePx: 0,
      meanDistancePx: 0,
      rmsDistancePx: 0,
    };
  }

  const sourceArc = buildNormalizedArcLength(sourcePoints);
  let maxDistancePx = 0;
  let sumDistancePx = 0;
  let sumDistanceSq = 0;
  for (let index = 0; index < sourcePoints.length; index += 1) {
    const targetIndex = Math.max(
      0,
      Math.min(sampledPoints.length - 1, Math.round(sourceArc[index]! * (sampledPoints.length - 1)))
    );
    const distancePx = distance2D(sourcePoints[index]!, sampledPoints[targetIndex]!);
    maxDistancePx = Math.max(maxDistancePx, distancePx);
    sumDistancePx += distancePx;
    sumDistanceSq += distancePx * distancePx;
  }

  const count = Math.max(1, sourcePoints.length);
  return {
    maxDistancePx,
    meanDistancePx: sumDistancePx / count,
    rmsDistancePx: Math.sqrt(sumDistanceSq / count),
  };
}

function buildBrushSnapshot(capture: StrokeCaptureData): SplineLabBrushSnapshot {
  const tool = isRecord(capture.metadata.tool) ? capture.metadata.tool : {};
  return {
    currentTool: asNullableString(tool.currentTool),
    color: asNullableString(tool.brushColor),
    size: Math.max(1, asFiniteNumber(tool.brushSize, 1)),
    flow: clamp01(asFiniteNumber(tool.brushFlow, 1)),
    opacity: clamp01(asFiniteNumber(tool.brushOpacity, 1)),
    hardness: Math.max(0, Math.min(100, asFiniteNumber(tool.brushHardness, 100))),
    spacing: Math.max(0.01, asFiniteNumber(tool.brushSpacing, 0.1)),
    pressureCurve: asNullableString(tool.pressureCurve),
    pressureSizeEnabled: asBoolean(tool.pressureSizeEnabled),
    pressureFlowEnabled: asBoolean(tool.pressureFlowEnabled),
    pressureOpacityEnabled: asBoolean(tool.pressureOpacityEnabled),
  };
}

function summarizeDiagnostics(
  capture: StrokeCaptureData,
  sequence: SplineLabSequence,
  fit: SplineFitResult,
  sampledPoints: SyntheticStrokePoint[]
): SplineLabDiagnostics {
  const anchors = fit.path.anchors;
  const endpointCount = anchors.filter((anchor) => anchor.role === 'endpoint').length;
  const turnCount = anchors.filter((anchor) => anchor.role === 'turn').length;
  const supportCount = anchors.filter((anchor) => anchor.role === 'support').length;
  const collapsedHandleAnchors = anchors.filter((anchor) => {
    const handleInCollapsed = distance2D(anchor, anchor.handleIn) <= HANDLE_COLLAPSE_EPSILON_PX;
    const handleOutCollapsed = distance2D(anchor, anchor.handleOut) <= HANDLE_COLLAPSE_EPSILON_PX;
    return handleInCollapsed && handleOutCollapsed;
  });
  const distanceMetrics = computeDistanceMetrics(
    sequence.samples.map(mapSampleToStrokePoint),
    sampledPoints
  );

  return {
    captureSampleCount: capture.samples.length,
    strokeCountInCapture: extractStrokeSequences(capture.samples).length,
    analyzedStrokeCount: 1,
    selectedStrokeIndex: sequence.index,
    selectedPointerId: sequence.pointerId,
    selectedStrokeSampleCount: sequence.samples.length,
    selectedStrokePathLengthPx: sequence.pathLengthPx,
    anchorCount: anchors.length,
    endpointCount,
    turnCount,
    supportCount,
    collapsedHandleAnchorCount: collapsedHandleAnchors.length,
    collapsedHandleNonEndpointCount: collapsedHandleAnchors.filter(
      (anchor) => anchor.role !== 'endpoint'
    ).length,
    collapsedHandleAnchorIds: collapsedHandleAnchors.map((anchor) => anchor.id),
    autoClosed: fit.autoClosed,
    resampledPointCount: fit.resampledPointCount,
    smoothedPointCount: fit.smoothedPointCount,
    maxFitErrorPx: fit.maxFitErrorPx,
    meanFitErrorPx: fit.meanFitErrorPx,
    softBudgetExceeded: fit.softBudgetExceeded,
    maxDistancePx: distanceMetrics.maxDistancePx,
    meanDistancePx: distanceMetrics.meanDistancePx,
    rmsDistancePx: distanceMetrics.rmsDistancePx,
    totalCollapsedHandleNonEndpointCount: collapsedHandleAnchors.filter(
      (anchor) => anchor.role !== 'endpoint'
    ).length,
    worstStrokeIndex: sequence.index,
    worstMaxDistancePx: distanceMetrics.maxDistancePx,
    meanRmsDistancePx: distanceMetrics.rmsDistancePx,
  };
}

export function createSplineLabArtifact(
  capture: StrokeCaptureData,
  {
    closeThresholdPx = DEFAULT_CLOSE_THRESHOLD_PX,
    previewMaxSamples = DEFAULT_PREVIEW_MAX_SAMPLES,
    analysisMaxSamples = DEFAULT_ANALYSIS_MAX_SAMPLES,
  }: {
    closeThresholdPx?: number;
    previewMaxSamples?: number;
    analysisMaxSamples?: number;
  } = {}
): SplineLabArtifact {
  const sequence = selectPrimarySequence(capture.samples);
  if (!sequence || sequence.samples.length < 2) {
    throw new Error('capture does not contain a valid stroke sequence');
  }

  const selectedStrokePoints = sequence.samples.map(mapSampleToStrokePoint);
  const brushSnapshot = buildBrushSnapshot(capture);
  const fit = fitStrokeToCubicSpline(selectedStrokePoints, {
    closeThresholdPx,
  });
  if (fit.path.anchors.length < 2) {
    throw new Error('spline fit did not produce enough anchors');
  }

  const pressureCurve = buildSplinePressureCurve(selectedStrokePoints);
  const sampledPreviewPoints = sampleSplineStroke({
    path: fit.path,
    pressureCurve,
    brushSnapshot: {
      size: brushSnapshot.size,
      spacing: brushSnapshot.spacing,
    },
    maxSamples: Math.max(2, previewMaxSamples),
  });
  const analysisSampledPoints = sampleSplineStroke({
    path: fit.path,
    pressureCurve,
    brushSnapshot: DEFAULT_ANALYSIS_SAMPLE_BRUSH,
    maxSamples: Math.max(16, analysisMaxSamples),
  });
  const diagnostics = summarizeDiagnostics(capture, sequence, fit, analysisSampledPoints);

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    algorithm: {
      fit: 'fitStrokeToCubicSpline',
      closeThresholdPx,
      previewMaxSamples: Math.max(2, previewMaxSamples),
      analysisMaxSamples: Math.max(16, analysisMaxSamples),
    },
    capture,
    brushSnapshot,
    selectedStroke: {
      pointerId: sequence.pointerId,
      index: sequence.index,
      pointCount: selectedStrokePoints.length,
      pathLengthPx: sequence.pathLengthPx,
      points: selectedStrokePoints,
    },
    fit,
    pressureCurve,
    sampledPreviewPoints,
    analysisSampledPoints,
    diagnostics,
  };
}

export function isSplineLabArtifact(value: unknown): value is SplineLabArtifact {
  if (!isRecord(value) || value.version !== 1) {
    return false;
  }
  const capture = value.capture;
  if (!isRecord(capture) || !Array.isArray((capture as { samples?: unknown }).samples)) {
    return false;
  }
  const fit = value.fit;
  const path = isRecord(fit) ? fit.path : null;
  if (
    !isRecord(fit) ||
    !isRecord(path) ||
    !Array.isArray((path as { anchors?: unknown }).anchors)
  ) {
    return false;
  }
  if (!Array.isArray(value.sampledPreviewPoints) || !Array.isArray(value.analysisSampledPoints)) {
    return false;
  }
  return isRecord(value.diagnostics);
}
