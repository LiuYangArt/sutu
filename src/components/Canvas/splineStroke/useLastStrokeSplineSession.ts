import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LOCKED_NOISE_SETTINGS, useToolStore, type ToolType } from '@/stores/tool';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { fitStrokeToCubicSpline, DEFAULT_CLOSE_THRESHOLD_PX } from './fitStrokeToCubicSpline';
import { sampleSplineStroke } from './sampleSplineStroke';
import { buildSplinePressureCurve } from './splinePressureCurve';
import {
  cloneSplinePath,
  getFrameCenter,
  resolveScaledFrameBounds,
  resolveSplineFrameBounds,
  rotateSplinePath,
  translateSplinePath,
  transformSplinePathFromFrame,
} from './splineTransformUtils';
import type { SplineLabBrushSnapshot } from './splineLabArtifact';
import type {
  LastStrokeCapture,
  SplineAnchor,
  SplineFrameBounds,
  SplinePathModel,
  SplinePressureCurve,
  SplineTransformCorner,
  SyntheticStrokePoint,
} from './types';

type SessionStatus = 'idle' | 'editing' | 'applying';

const LOCAL_HISTORY_LIMIT = 200;
const PREVIEW_MAX_FPS = 30;
const PREVIEW_MIN_INTERVAL_MS = 1000 / PREVIEW_MAX_FPS;

interface ReplayLatestSplineResult {
  ok: boolean;
  path?: string;
  anchorCount?: number;
  selectedStrokeIndex?: number;
  error?: string;
}

export interface LastStrokeSplineSessionState {
  status: SessionStatus;
  capture: LastStrokeCapture | null;
  spline: SplinePathModel | null;
  regularSplinePath: SplinePathModel | null;
  circleSplinePath: SplinePathModel | null;
  isCircleMode: boolean;
  canConvertToCircle: boolean;
  pressureCurve: SplinePressureCurve | null;
  renderBrushSnapshot: BrushRenderConfig | null;
  frameBounds: SplineFrameBounds | null;
  sampledPreviewPoints: SyntheticStrokePoint[];
}

type TransformDragState =
  | {
      type: 'corner-scale';
      pointerId: number;
      corner: SplineTransformCorner;
      startSpline: SplinePathModel;
      startFrame: SplineFrameBounds;
      preserveAspect: boolean;
    }
  | {
      type: 'rotate';
      pointerId: number;
      startSpline: SplinePathModel;
      startFrame: SplineFrameBounds;
      center: { x: number; y: number };
      startAngle: number;
    }
  | {
      type: 'move';
      pointerId: number;
      startSpline: SplinePathModel;
      startPoint: { x: number; y: number };
    };

export interface UseLastStrokeSplineSessionParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  suspendAutoCommitForTemporaryEyedropper?: boolean;
  abortCurrentStroke: () => Promise<void>;
  renderSyntheticStrokePreview: (
    points: SyntheticStrokePoint[],
    brushSnapshot: BrushRenderConfig
  ) => Promise<void>;
  applySyntheticStroke: (
    points: SyntheticStrokePoint[],
    brushSnapshot: BrushRenderConfig
  ) => Promise<void>;
  onApplyFailed?: (error: unknown) => void;
  closeThresholdPx?: number;
}

const IDLE_STATE: LastStrokeSplineSessionState = {
  status: 'idle',
  capture: null,
  spline: null,
  regularSplinePath: null,
  circleSplinePath: null,
  isCircleMode: false,
  canConvertToCircle: false,
  pressureCurve: null,
  renderBrushSnapshot: null,
  frameBounds: null,
  sampledPreviewPoints: [],
};

const ENDPOINT_HANDLE_EPSILON = 1e-3;
const ENDPOINT_HANDLE_LENGTH_RATIO = 0.32;
const ENDPOINT_HANDLE_MIN_LENGTH = 6;
const ENDPOINT_HANDLE_MAX_LENGTH = 96;

function cloneCapture(capture: LastStrokeCapture): LastStrokeCapture {
  return {
    pointerId: capture.pointerId,
    layerId: capture.layerId,
    tool: capture.tool,
    brushSnapshot: {
      ...capture.brushSnapshot,
    },
    points: capture.points.map((point) => ({ ...point })),
  };
}

function isEditingStatus(status: SessionStatus): boolean {
  return status === 'editing' || status === 'applying';
}

function shouldSuspendAutoCommitForToolSwitch(
  currentTool: ToolType,
  suspendAutoCommitForTemporaryEyedropper: boolean
): boolean {
  return suspendAutoCommitForTemporaryEyedropper && currentTool === 'eyedropper';
}

function areAnchorsEqual(left: SplineAnchor, right: SplineAnchor): boolean {
  return (
    left.id === right.id &&
    left.x === right.x &&
    left.y === right.y &&
    left.handleIn.x === right.handleIn.x &&
    left.handleIn.y === right.handleIn.y &&
    left.handleOut.x === right.handleOut.x &&
    left.handleOut.y === right.handleOut.y &&
    left.kind === right.kind &&
    left.role === right.role
  );
}

function deriveSessionState(nextState: LastStrokeSplineSessionState): LastStrokeSplineSessionState {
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

function areSplinePathsEqual(left: SplinePathModel | null, right: SplinePathModel | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.closed !== right.closed || left.anchors.length !== right.anchors.length) {
    return false;
  }
  return left.anchors.every((anchor, index) => areAnchorsEqual(anchor, right.anchors[index]!));
}

function distanceBetweenPoints(
  left: { x: number; y: number },
  right: { x: number; y: number }
): number {
  return Math.hypot(right.x - left.x, right.y - left.y);
}

function normalizeDirection(
  from: { x: number; y: number },
  to: { x: number; y: number }
): { x: number; y: number } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length <= 1e-6) {
    return null;
  }
  return {
    x: dx / length,
    y: dy / length,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function hasVisibleEndpointHandle(anchor: SplineAnchor): boolean {
  const inDistance = distanceBetweenPoints(anchor, anchor.handleIn);
  const outDistance = distanceBetweenPoints(anchor, anchor.handleOut);
  return inDistance > ENDPOINT_HANDLE_EPSILON || outDistance > ENDPOINT_HANDLE_EPSILON;
}

function synthesizeEndpointHandles(
  anchor: SplineAnchor,
  previousAnchor: SplineAnchor,
  nextAnchor: SplineAnchor
): Pick<SplineAnchor, 'handleIn' | 'handleOut'> {
  const toPrevious = normalizeDirection(anchor, previousAnchor);
  const toNext = normalizeDirection(anchor, nextAnchor);
  const fallback = toNext ?? toPrevious ?? { x: 1, y: 0 };
  const inDirection = toPrevious ?? { x: -fallback.x, y: -fallback.y };
  const outDirection = toNext ?? fallback;
  const inSegmentLength = distanceBetweenPoints(anchor, previousAnchor);
  const outSegmentLength = distanceBetweenPoints(anchor, nextAnchor);
  const inHandleLength = clamp(
    inSegmentLength * ENDPOINT_HANDLE_LENGTH_RATIO,
    ENDPOINT_HANDLE_MIN_LENGTH,
    ENDPOINT_HANDLE_MAX_LENGTH
  );
  const outHandleLength = clamp(
    outSegmentLength * ENDPOINT_HANDLE_LENGTH_RATIO,
    ENDPOINT_HANDLE_MIN_LENGTH,
    ENDPOINT_HANDLE_MAX_LENGTH
  );
  return {
    handleIn: {
      x: anchor.x + inDirection.x * inHandleLength,
      y: anchor.y + inDirection.y * inHandleLength,
    },
    handleOut: {
      x: anchor.x + outDirection.x * outHandleLength,
      y: anchor.y + outDirection.y * outHandleLength,
    },
  };
}

function applyClosedStateToEndpoints(path: SplinePathModel, closed: boolean): SplinePathModel {
  const nextPath = cloneSplinePath(path);
  nextPath.closed = closed;
  const anchorCount = nextPath.anchors.length;
  if (anchorCount <= 0) {
    return nextPath;
  }

  const firstIndex = 0;
  const lastIndex = anchorCount - 1;

  if (!closed) {
    const first = nextPath.anchors[firstIndex]!;
    const last = nextPath.anchors[lastIndex]!;
    nextPath.anchors[firstIndex] = {
      ...first,
      role: 'endpoint',
      handleIn: { x: first.x, y: first.y },
      handleOut: { x: first.x, y: first.y },
    };
    if (lastIndex !== firstIndex) {
      nextPath.anchors[lastIndex] = {
        ...last,
        role: 'endpoint',
        handleIn: { x: last.x, y: last.y },
        handleOut: { x: last.x, y: last.y },
      };
    }
    return nextPath;
  }

  const updateEndpoint = (endpointIndex: number, previousIndex: number, nextIndex: number) => {
    const endpoint = nextPath.anchors[endpointIndex]!;
    if (!hasVisibleEndpointHandle(endpoint)) {
      const resolvedHandles = synthesizeEndpointHandles(
        endpoint,
        nextPath.anchors[previousIndex]!,
        nextPath.anchors[nextIndex]!
      );
      nextPath.anchors[endpointIndex] = {
        ...endpoint,
        role: 'turn',
        ...resolvedHandles,
      };
      return;
    }
    nextPath.anchors[endpointIndex] = {
      ...endpoint,
      role: 'turn',
    };
  };

  const firstPreviousIndex = lastIndex;
  const firstNextIndex = anchorCount > 1 ? 1 : 0;
  updateEndpoint(firstIndex, firstPreviousIndex, firstNextIndex);

  if (lastIndex !== firstIndex) {
    const lastPreviousIndex = anchorCount > 1 ? anchorCount - 2 : 0;
    const lastNextIndex = firstIndex;
    updateEndpoint(lastIndex, lastPreviousIndex, lastNextIndex);
  }

  return nextPath;
}

function syncActiveSplineCaches(
  session: LastStrokeSplineSessionState,
  nextSpline: SplinePathModel
): LastStrokeSplineSessionState {
  if (session.isCircleMode) {
    return {
      ...session,
      spline: nextSpline,
      circleSplinePath: cloneSplinePath(nextSpline),
    };
  }
  return {
    ...session,
    spline: nextSpline,
    regularSplinePath: cloneSplinePath(nextSpline),
  };
}

function arePressureLutsEqual(
  left: Float32Array | undefined,
  right: Float32Array | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function areBrushSnapshotsEqual(
  left: BrushRenderConfig | null,
  right: BrushRenderConfig | null
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.size === right.size &&
    left.flow === right.flow &&
    left.opacity === right.opacity &&
    left.hardness === right.hardness &&
    left.maskType === right.maskType &&
    left.spacing === right.spacing &&
    left.roundness === right.roundness &&
    left.angle === right.angle &&
    left.color === right.color &&
    left.backgroundColor === right.backgroundColor &&
    left.pressureSizeEnabled === right.pressureSizeEnabled &&
    left.pressureFlowEnabled === right.pressureFlowEnabled &&
    left.pressureOpacityEnabled === right.pressureOpacityEnabled &&
    arePressureLutsEqual(left.globalPressureLut, right.globalPressureLut) &&
    left.maxBrushSpeedPxPerMs === right.maxBrushSpeedPxPerMs &&
    left.brushSpeedSmoothingSamples === right.brushSpeedSmoothingSamples &&
    left.pressureInputGuaranteesDab === right.pressureInputGuaranteesDab &&
    left.toolSmoothingMode === right.toolSmoothingMode &&
    left.pressureCurve === right.pressureCurve &&
    left.texture === right.texture &&
    left.shapeDynamicsEnabled === right.shapeDynamicsEnabled &&
    left.shapeDynamics === right.shapeDynamics &&
    left.scatterEnabled === right.scatterEnabled &&
    left.scatter === right.scatter &&
    left.colorDynamicsEnabled === right.colorDynamicsEnabled &&
    left.colorDynamics === right.colorDynamics &&
    left.wetEdgeEnabled === right.wetEdgeEnabled &&
    left.wetEdge === right.wetEdge &&
    left.buildupEnabled === right.buildupEnabled &&
    left.transferEnabled === right.transferEnabled &&
    left.transfer === right.transfer &&
    left.textureEnabled === right.textureEnabled &&
    left.textureSettings === right.textureSettings &&
    left.noiseEnabled === right.noiseEnabled &&
    left.noiseSize === right.noiseSize &&
    left.noiseSizeJitter === right.noiseSizeJitter &&
    left.noiseDensityJitter === right.noiseDensityJitter &&
    left.dualBrushEnabled === right.dualBrushEnabled &&
    left.dualBrush === right.dualBrush &&
    left.tilingEnabled === right.tilingEnabled &&
    left.selectionHandledByGpu === right.selectionHandledByGpu &&
    left.strokeCompositeMode === right.strokeCompositeMode
  );
}

function buildReplayBrushSnapshot(
  tool: LastStrokeCapture['tool'],
  recorded: SplineLabBrushSnapshot
): BrushRenderConfig {
  const state = useToolStore.getState();
  return {
    size: recorded.size,
    flow: recorded.flow,
    opacity: recorded.opacity,
    hardness: recorded.hardness,
    maskType: state.brushMaskType,
    spacing: recorded.spacing,
    roundness: state.brushRoundness,
    angle: state.brushAngle,
    color:
      typeof recorded.color === 'string' && recorded.color.length > 0
        ? recorded.color
        : state.brushColor,
    backgroundColor: state.backgroundColor,
    pressureSizeEnabled: recorded.pressureSizeEnabled,
    pressureFlowEnabled: recorded.pressureFlowEnabled,
    pressureOpacityEnabled: recorded.pressureOpacityEnabled,
    toolSmoothingMode: state.toolSmoothingMode,
    pressureCurve: state.pressureCurve,
    texture: state.brushTexture,
    shapeDynamicsEnabled: state.shapeDynamicsEnabled,
    shapeDynamics: state.shapeDynamics,
    scatterEnabled: state.scatterEnabled,
    scatter: state.scatter,
    colorDynamicsEnabled: state.colorDynamicsEnabled,
    colorDynamics: state.colorDynamics,
    wetEdgeEnabled: state.wetEdgeEnabled,
    wetEdge: state.wetEdge,
    buildupEnabled: state.buildupEnabled,
    transferEnabled: state.transferEnabled,
    transfer: state.transfer,
    textureEnabled: state.textureEnabled,
    textureSettings: state.textureSettings,
    noiseEnabled: state.noiseEnabled,
    noiseSize: LOCKED_NOISE_SETTINGS.size,
    noiseSizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
    noiseDensityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
    dualBrushEnabled: state.dualBrushEnabled,
    dualBrush: state.dualBrush,
    tilingEnabled: state.tilingEnabled,
    selectionHandledByGpu: false,
    strokeCompositeMode: tool === 'eraser' ? 'erase' : 'paint',
  };
}

export function useLastStrokeSplineSession({
  activeLayerId,
  currentTool,
  suspendAutoCommitForTemporaryEyedropper = false,
  abortCurrentStroke,
  renderSyntheticStrokePreview,
  applySyntheticStroke,
  onApplyFailed,
  closeThresholdPx = DEFAULT_CLOSE_THRESHOLD_PX,
}: UseLastStrokeSplineSessionParams) {
  const [state, setState] = useState<LastStrokeSplineSessionState>(IDLE_STATE);
  const [, setHistoryVersion] = useState(0);

  const stateRef = useRef<LastStrokeSplineSessionState>(IDLE_STATE);
  const previewRafRef = useRef<number | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewDirtyRef = useRef(false);
  const previewRunningRef = useRef(false);
  const previewLastBuildAtRef = useRef(0);
  const cancelingRef = useRef(false);
  const transformDragRef = useRef<TransformDragState | null>(null);
  const undoStackRef = useRef<SplinePathModel[]>([]);
  const redoStackRef = useRef<SplinePathModel[]>([]);
  const commitState = useCallback((nextState: LastStrokeSplineSessionState) => {
    const derivedState = deriveSessionState(nextState);
    stateRef.current = derivedState;
    setState(derivedState);
  }, []);

  const updateState = useCallback(
    (updater: (prev: LastStrokeSplineSessionState) => LastStrokeSplineSessionState) => {
      setState((prev) => {
        const next = deriveSessionState(updater(prev));
        stateRef.current = next;
        return next;
      });
    },
    []
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const syncHistoryVersion = useCallback(() => {
    setHistoryVersion((version) => version + 1);
  }, []);

  const clearLocalHistory = useCallback(() => {
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncHistoryVersion();
  }, [syncHistoryVersion]);

  const primeLocalHistory = useCallback(
    (path: SplinePathModel) => {
      undoStackRef.current = [cloneSplinePath(path)];
      redoStackRef.current = [];
      syncHistoryVersion();
    },
    [syncHistoryVersion]
  );

  const pushLocalSnapshot = useCallback(
    (path: SplinePathModel | null): boolean => {
      if (!path) return false;
      const snapshot = cloneSplinePath(path);
      const last = undoStackRef.current[undoStackRef.current.length - 1] ?? null;
      if (areSplinePathsEqual(last, snapshot)) {
        return false;
      }

      undoStackRef.current = [...undoStackRef.current, snapshot];
      if (undoStackRef.current.length > LOCAL_HISTORY_LIMIT) {
        undoStackRef.current = undoStackRef.current.slice(
          undoStackRef.current.length - LOCAL_HISTORY_LIMIT
        );
      }
      redoStackRef.current = [];
      syncHistoryVersion();
      return true;
    },
    [syncHistoryVersion]
  );

  const clearSessionState = useCallback(() => {
    previewLastBuildAtRef.current = 0;
    transformDragRef.current = null;
    clearLocalHistory();
    commitState(IDLE_STATE);
  }, [clearLocalHistory, commitState]);

  const rebuildPreviewNow = useCallback(async (): Promise<void> => {
    const session = stateRef.current;
    if (
      session.status === 'idle' ||
      !session.capture ||
      !session.spline ||
      !session.pressureCurve ||
      !session.renderBrushSnapshot
    ) {
      return;
    }

    const sampled = sampleSplineStroke({
      path: session.spline,
      pressureCurve: session.pressureCurve,
      brushSnapshot: session.renderBrushSnapshot,
    });

    updateState((prev) => {
      if (prev.status === 'idle') return prev;
      return {
        ...prev,
        sampledPreviewPoints: sampled,
      };
    });
    await renderSyntheticStrokePreview(sampled, session.renderBrushSnapshot);
  }, [renderSyntheticStrokePreview, updateState]);

  const flushPreviewRebuild = useCallback(() => {
    if (previewRunningRef.current) return;
    previewRunningRef.current = true;

    const run = () => {
      previewRafRef.current = requestAnimationFrame(() => {
        previewRafRef.current = null;
        if (!previewDirtyRef.current) {
          previewRunningRef.current = false;
          return;
        }
        const now = performance.now();
        const elapsed = now - previewLastBuildAtRef.current;
        if (
          previewLastBuildAtRef.current > 0 &&
          Number.isFinite(elapsed) &&
          elapsed < PREVIEW_MIN_INTERVAL_MS
        ) {
          const waitMs = Math.max(0, PREVIEW_MIN_INTERVAL_MS - elapsed);
          if (previewTimerRef.current !== null) {
            clearTimeout(previewTimerRef.current);
          }
          previewTimerRef.current = window.setTimeout(() => {
            previewTimerRef.current = null;
            run();
          }, waitMs);
          return;
        }

        previewDirtyRef.current = false;
        previewLastBuildAtRef.current = now;
        void rebuildPreviewNow()
          .catch((error) => {
            console.warn('[SplineStroke] Failed to rebuild preview', error);
          })
          .finally(() => {
            if (previewDirtyRef.current) {
              run();
              return;
            }
            previewRunningRef.current = false;
          });
      });
    };

    run();
  }, [rebuildPreviewNow]);

  const schedulePreviewRebuild = useCallback(() => {
    previewDirtyRef.current = true;
    flushPreviewRebuild();
  }, [flushPreviewRebuild]);

  const cancelSession = useCallback(
    async (_reason: string = 'manual'): Promise<void> => {
      if (cancelingRef.current) return;
      const current = stateRef.current;
      if (!isEditingStatus(current.status)) {
        return;
      }
      cancelingRef.current = true;
      previewDirtyRef.current = false;
      if (previewRafRef.current !== null) {
        cancelAnimationFrame(previewRafRef.current);
        previewRafRef.current = null;
      }
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      try {
        await abortCurrentStroke();
      } finally {
        clearSessionState();
        cancelingRef.current = false;
      }
    },
    [abortCurrentStroke, clearSessionState]
  );

  const commitSession = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (
      current.status !== 'editing' ||
      !current.capture ||
      !current.spline ||
      !current.pressureCurve ||
      !current.renderBrushSnapshot
    ) {
      return false;
    }

    const sampled =
      current.sampledPreviewPoints.length > 0
        ? current.sampledPreviewPoints
        : sampleSplineStroke({
            path: current.spline,
            pressureCurve: current.pressureCurve,
            brushSnapshot: current.renderBrushSnapshot,
          });

    updateState((prev) => {
      if (prev.status !== 'editing') return prev;
      return {
        ...prev,
        status: 'applying',
        sampledPreviewPoints: sampled,
      };
    });

    try {
      await applySyntheticStroke(sampled, current.renderBrushSnapshot);
      clearSessionState();
      return true;
    } catch (error) {
      updateState((prev) => {
        if (prev.status === 'idle') return prev;
        return {
          ...prev,
          status: 'editing',
        };
      });
      onApplyFailed?.(error);
      schedulePreviewRebuild();
      return false;
    }
  }, [applySyntheticStroke, clearSessionState, onApplyFailed, schedulePreviewRebuild, updateState]);

  const startSessionFromCapture = useCallback(
    async (capture: LastStrokeCapture): Promise<boolean> => {
      const captureSnapshot = cloneCapture(capture);
      const regularFit = fitStrokeToCubicSpline(captureSnapshot.points, {
        closeThresholdPx,
        preferNearLoopEllipse: false,
      });
      if (regularFit.path.anchors.length < 2) {
        return false;
      }
      const regularSplinePath = cloneSplinePath(regularFit.path);
      let circleSplinePath: SplinePathModel | null = null;
      let canConvertToCircle = regularFit.canConvertToCircle;
      if (canConvertToCircle) {
        const circleFit = fitStrokeToCubicSpline(captureSnapshot.points, {
          closeThresholdPx,
          preferNearLoopEllipse: true,
        });
        if (circleFit.convertedToCircle && circleFit.path.anchors.length >= 2) {
          circleSplinePath = applyClosedStateToEndpoints(circleFit.path, true);
        } else {
          canConvertToCircle = false;
        }
      }

      const pressureCurve = buildSplinePressureCurve(captureSnapshot.points);
      const nextState: LastStrokeSplineSessionState = {
        status: 'editing',
        capture: captureSnapshot,
        spline: regularSplinePath,
        regularSplinePath,
        circleSplinePath,
        isCircleMode: false,
        canConvertToCircle,
        pressureCurve,
        renderBrushSnapshot: {
          ...captureSnapshot.brushSnapshot,
        },
        frameBounds: null,
        sampledPreviewPoints: [],
      };
      previewLastBuildAtRef.current = 0;
      primeLocalHistory(regularSplinePath);
      commitState(nextState);
      schedulePreviewRebuild();
      return true;
    },
    [closeThresholdPx, commitState, primeLocalHistory, schedulePreviewRebuild]
  );

  const applySplinePath = useCallback(
    (mutator: (path: SplinePathModel) => SplinePathModel): boolean => {
      const current = stateRef.current;
      if (current.status !== 'editing' || !current.spline) {
        return false;
      }

      const draft = cloneSplinePath(current.spline);
      const produced = mutator(draft);
      if (areSplinePathsEqual(current.spline, produced)) {
        return false;
      }

      commitState(syncActiveSplineCaches(current, produced));
      schedulePreviewRebuild();
      return true;
    },
    [commitState, schedulePreviewRebuild]
  );

  const moveAnchor = useCallback(
    (anchorId: string, x: number, y: number) => {
      applySplinePath((path) => {
        const index = path.anchors.findIndex((anchor) => anchor.id === anchorId);
        if (index < 0) return path;
        const anchor = path.anchors[index]!;
        const deltaX = x - anchor.x;
        const deltaY = y - anchor.y;
        path.anchors[index] = {
          ...anchor,
          x,
          y,
          handleIn: {
            x: anchor.handleIn.x + deltaX,
            y: anchor.handleIn.y + deltaY,
          },
          handleOut: {
            x: anchor.handleOut.x + deltaX,
            y: anchor.handleOut.y + deltaY,
          },
        };
        return path;
      });
    },
    [applySplinePath]
  );

  const moveHandle = useCallback(
    (anchorId: string, side: 'in' | 'out', x: number, y: number) => {
      applySplinePath((path) => {
        const index = path.anchors.findIndex((anchor) => anchor.id === anchorId);
        if (index < 0) return path;
        const anchor = path.anchors[index]!;
        const nextAnchor = {
          ...anchor,
          handleIn: { ...anchor.handleIn },
          handleOut: { ...anchor.handleOut },
        };
        if (side === 'in') {
          nextAnchor.handleIn = { x, y };
          if (anchor.kind === 'smooth') {
            nextAnchor.handleOut = {
              x: anchor.x + (anchor.x - x),
              y: anchor.y + (anchor.y - y),
            };
          }
        } else {
          nextAnchor.handleOut = { x, y };
          if (anchor.kind === 'smooth') {
            nextAnchor.handleIn = {
              x: anchor.x + (anchor.x - x),
              y: anchor.y + (anchor.y - y),
            };
          }
        }
        path.anchors[index] = nextAnchor;
        return path;
      });
    },
    [applySplinePath]
  );

  const beginTransformDrag = useCallback(
    (
      params:
        | {
            type: 'corner-scale';
            pointerId: number;
            corner: SplineTransformCorner;
            preserveAspect: boolean;
          }
        | {
            type: 'rotate';
            pointerId: number;
            startPoint: { x: number; y: number };
          }
        | {
            type: 'move';
            pointerId: number;
            startPoint: { x: number; y: number };
          }
    ): boolean => {
      const current = stateRef.current;
      if (current.status !== 'editing' || !current.spline || !current.frameBounds) {
        return false;
      }

      if (params.type === 'corner-scale') {
        transformDragRef.current = {
          type: 'corner-scale',
          pointerId: params.pointerId,
          corner: params.corner,
          startSpline: cloneSplinePath(current.spline),
          startFrame: { ...current.frameBounds },
          preserveAspect: params.preserveAspect,
        };
        return true;
      }

      if (params.type === 'move') {
        transformDragRef.current = {
          type: 'move',
          pointerId: params.pointerId,
          startSpline: cloneSplinePath(current.spline),
          startPoint: params.startPoint,
        };
        return true;
      }

      const center = getFrameCenter(current.frameBounds);
      transformDragRef.current = {
        type: 'rotate',
        pointerId: params.pointerId,
        startSpline: cloneSplinePath(current.spline),
        startFrame: { ...current.frameBounds },
        center,
        startAngle: Math.atan2(params.startPoint.y - center.y, params.startPoint.x - center.x),
      };
      return true;
    },
    []
  );

  const updateTransformDrag = useCallback(
    (params: {
      pointerId: number;
      point: { x: number; y: number };
      preserveAspect?: boolean;
    }): boolean => {
      const drag = transformDragRef.current;
      if (!drag || drag.pointerId !== params.pointerId) {
        return false;
      }

      let nextSpline: SplinePathModel;
      if (drag.type === 'corner-scale') {
        const nextFrame = resolveScaledFrameBounds({
          frame: drag.startFrame,
          corner: drag.corner,
          nextPoint: params.point,
          preserveAspect: params.preserveAspect ?? drag.preserveAspect,
        });
        nextSpline = transformSplinePathFromFrame(drag.startSpline, drag.startFrame, nextFrame);
      } else if (drag.type === 'move') {
        nextSpline = translateSplinePath(
          drag.startSpline,
          params.point.x - drag.startPoint.x,
          params.point.y - drag.startPoint.y
        );
      } else {
        const nextAngle = Math.atan2(
          params.point.y - drag.center.y,
          params.point.x - drag.center.x
        );
        nextSpline = rotateSplinePath(drag.startSpline, drag.center, nextAngle - drag.startAngle);
      }

      const current = stateRef.current;
      if (current.status !== 'editing') {
        return false;
      }
      commitState(syncActiveSplineCaches(current, nextSpline));
      schedulePreviewRebuild();
      return true;
    },
    [commitState, schedulePreviewRebuild]
  );

  const finishTransformDrag = useCallback(
    (pointerId: number): boolean => {
      const drag = transformDragRef.current;
      if (!drag || drag.pointerId !== pointerId) {
        return false;
      }
      transformDragRef.current = null;
      const current = stateRef.current;
      if (current.status !== 'editing' || !current.spline) {
        return false;
      }
      return pushLocalSnapshot(current.spline);
    },
    [pushLocalSnapshot]
  );

  const syncRenderBrushSnapshot = useCallback(
    (brushSnapshot: BrushRenderConfig | null | undefined): boolean => {
      if (!brushSnapshot) return false;
      const current = stateRef.current;
      if (current.status !== 'editing') {
        return false;
      }
      if (areBrushSnapshotsEqual(current.renderBrushSnapshot, brushSnapshot)) {
        return false;
      }

      const nextBrushSnapshot: BrushRenderConfig = { ...brushSnapshot };
      commitState({
        ...current,
        renderBrushSnapshot: nextBrushSnapshot,
        sampledPreviewPoints: [],
      });
      schedulePreviewRebuild();
      return true;
    },
    [commitState, schedulePreviewRebuild]
  );

  const setClosed = useCallback(
    (closed: boolean) => {
      const current = stateRef.current;
      if (
        current.status !== 'editing' ||
        !current.spline ||
        current.isCircleMode ||
        current.spline.closed === closed
      ) {
        return;
      }
      const nextPath = applyClosedStateToEndpoints(current.spline, closed);
      updateState((prev) => {
        if (prev.status !== 'editing' || prev.isCircleMode) {
          return prev;
        }
        return syncActiveSplineCaches(prev, nextPath);
      });
      schedulePreviewRebuild();
      pushLocalSnapshot(nextPath);
    },
    [pushLocalSnapshot, schedulePreviewRebuild, updateState]
  );

  const toggleCircleMode = useCallback(
    (nextCircleMode: boolean): boolean => {
      const current = stateRef.current;
      if (
        current.status !== 'editing' ||
        !current.spline ||
        !current.canConvertToCircle ||
        nextCircleMode === current.isCircleMode
      ) {
        return false;
      }

      if (nextCircleMode) {
        if (!current.circleSplinePath) {
          return false;
        }
        const nextSpline = applyClosedStateToEndpoints(current.circleSplinePath, true);
        commitState({
          ...current,
          spline: nextSpline,
          regularSplinePath: cloneSplinePath(current.spline),
          circleSplinePath: cloneSplinePath(nextSpline),
          isCircleMode: true,
        });
        primeLocalHistory(nextSpline);
        schedulePreviewRebuild();
        return true;
      }

      const fallbackRegularSpline = current.regularSplinePath ?? cloneSplinePath(current.spline);
      const nextSpline = cloneSplinePath(fallbackRegularSpline);
      commitState({
        ...current,
        spline: nextSpline,
        regularSplinePath: cloneSplinePath(nextSpline),
        circleSplinePath: cloneSplinePath(current.spline),
        isCircleMode: false,
      });
      primeLocalHistory(nextSpline);
      schedulePreviewRebuild();
      return true;
    },
    [commitState, primeLocalHistory, schedulePreviewRebuild]
  );

  const finalizePendingEdit = useCallback((): boolean => {
    const current = stateRef.current;
    if (current.status !== 'editing' || !current.spline) {
      return false;
    }
    return pushLocalSnapshot(current.spline);
  }, [pushLocalSnapshot]);

  const undoLocal = useCallback((): boolean => {
    const current = stateRef.current;
    if (current.status !== 'editing' || !current.spline || undoStackRef.current.length <= 1) {
      return false;
    }

    const latest = undoStackRef.current[undoStackRef.current.length - 1]!;
    const previous = undoStackRef.current[undoStackRef.current.length - 2]!;
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    redoStackRef.current = [...redoStackRef.current, cloneSplinePath(latest)];
    syncHistoryVersion();

    updateState((prev) => {
      if (prev.status !== 'editing') {
        return prev;
      }
      return syncActiveSplineCaches(prev, cloneSplinePath(previous));
    });
    schedulePreviewRebuild();
    return true;
  }, [schedulePreviewRebuild, syncHistoryVersion, updateState]);

  const redoLocal = useCallback((): boolean => {
    const current = stateRef.current;
    if (current.status !== 'editing' || !current.spline || redoStackRef.current.length <= 0) {
      return false;
    }

    const next = redoStackRef.current[redoStackRef.current.length - 1]!;
    redoStackRef.current = redoStackRef.current.slice(0, -1);
    undoStackRef.current = [...undoStackRef.current, cloneSplinePath(next)];
    syncHistoryVersion();

    updateState((prev) => {
      if (prev.status !== 'editing') {
        return prev;
      }
      return syncActiveSplineCaches(prev, cloneSplinePath(next));
    });
    schedulePreviewRebuild();
    return true;
  }, [schedulePreviewRebuild, syncHistoryVersion, updateState]);

  const isEditingActive = useCallback(() => {
    return isEditingStatus(stateRef.current.status);
  }, []);

  useEffect(() => {
    window.__splineLabReplayLatestAsSession = async (): Promise<ReplayLatestSplineResult> => {
      try {
        const loadLatest = window.__splineLabLoadLatest;
        if (typeof loadLatest !== 'function') {
          return {
            ok: false,
            error: 'Spline Lab load API unavailable',
          };
        }
        if (!activeLayerId) {
          return {
            ok: false,
            error: 'No active layer selected',
          };
        }
        if (currentTool !== 'brush' && currentTool !== 'eraser') {
          return {
            ok: false,
            error: 'Current tool must be brush or eraser',
          };
        }
        if (isEditingActive()) {
          return {
            ok: false,
            error: 'A spline session is already active',
          };
        }

        const loaded = await loadLatest();
        if (!loaded?.artifact) {
          return {
            ok: false,
            error: 'Spline Lab latest artifact not found',
          };
        }
        const selectedStroke = loaded.artifact.selectedStroke;
        const selectedPoints = selectedStroke?.points ?? [];
        if (selectedPoints.length < 2) {
          return {
            ok: false,
            error: 'Selected stroke in latest artifact is invalid',
          };
        }

        const pointerId =
          typeof selectedStroke.pointerId === 'number' && Number.isInteger(selectedStroke.pointerId)
            ? selectedStroke.pointerId
            : 0;
        const brushSnapshot = buildReplayBrushSnapshot(currentTool, loaded.artifact.brushSnapshot);
        const started = await Promise.resolve(
          startSessionFromCapture({
            pointerId,
            layerId: activeLayerId,
            tool: currentTool,
            brushSnapshot,
            points: selectedPoints.map((point) => ({ ...point })),
          })
        );

        if (!started) {
          return {
            ok: false,
            error: 'Failed to start spline session from latest artifact',
          };
        }

        return {
          ok: true,
          path: loaded.path,
          anchorCount: loaded.artifact.fit.path.anchors.length,
          selectedStrokeIndex: loaded.artifact.selectedStroke.index,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    };

    return () => {
      delete window.__splineLabReplayLatestAsSession;
    };
  }, [activeLayerId, currentTool, isEditingActive, startSessionFromCapture]);

  useEffect(() => {
    const current = stateRef.current;
    if (!isEditingStatus(current.status) || !current.capture) {
      return;
    }
    if (activeLayerId !== current.capture.layerId) {
      void cancelSession('context-changed');
      return;
    }
    if (currentTool !== current.capture.tool) {
      if (
        shouldSuspendAutoCommitForToolSwitch(currentTool, suspendAutoCommitForTemporaryEyedropper)
      ) {
        return;
      }
      void commitSession();
    }
  }, [
    activeLayerId,
    cancelSession,
    commitSession,
    currentTool,
    suspendAutoCommitForTemporaryEyedropper,
  ]);

  useEffect(() => {
    return () => {
      previewDirtyRef.current = false;
      if (previewRafRef.current !== null) {
        cancelAnimationFrame(previewRafRef.current);
        previewRafRef.current = null;
      }
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, []);

  const canLocalUndo = (undoStackRef.current.length ?? 0) > 1;
  const canLocalRedo = (redoStackRef.current.length ?? 0) > 0;

  const result = useMemo(
    () => ({
      state,
      canLocalUndo,
      canLocalRedo,
      startSessionFromCapture,
      cancelSession,
      commitSession,
      beginTransformDrag,
      updateTransformDrag,
      finishTransformDrag,
      syncRenderBrushSnapshot,
      moveAnchor,
      moveHandle,
      setClosed,
      toggleCircleMode,
      finalizePendingEdit,
      undoLocal,
      redoLocal,
      isEditingActive,
      isCircleMode: state.isCircleMode,
      canConvertToCircle: state.canConvertToCircle,
    }),
    [
      canLocalRedo,
      canLocalUndo,
      cancelSession,
      commitSession,
      beginTransformDrag,
      finalizePendingEdit,
      finishTransformDrag,
      isEditingActive,
      moveAnchor,
      moveHandle,
      redoLocal,
      setClosed,
      toggleCircleMode,
      syncRenderBrushSnapshot,
      startSessionFromCapture,
      state,
      undoLocal,
      updateTransformDrag,
    ]
  );

  return result;
}
