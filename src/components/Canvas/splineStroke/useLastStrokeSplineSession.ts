import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ToolType } from '@/stores/tool';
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
import type {
  LastStrokeCapture,
  LastStrokeSplineSeed,
  SplineFrameBounds,
  SplinePathModel,
  SplinePressureCurve,
  SplineTransformCorner,
  SyntheticStrokePoint,
} from './types';
import {
  applyClosedStateToEndpoints,
  areBrushSnapshotsEqual,
  areSplinePathsEqual,
  buildReplayBrushSnapshot,
  cloneCapture,
  isEditingStatus,
  shouldSuspendAutoCommitForToolSwitch,
} from './useLastStrokeSplineSessionHelpers';
import { prepareStrokeSplineSeed } from './useLastStrokeSplineSessionSeedUtils';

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

  const startSessionFromSplineSeed = useCallback(
    async (seed: LastStrokeSplineSeed): Promise<boolean> => {
      const preparedSeed = prepareStrokeSplineSeed(seed);
      if (!preparedSeed) {
        return false;
      }
      const pressureCurve = buildSplinePressureCurve(preparedSeed.capture.points);
      const nextState: LastStrokeSplineSessionState = {
        status: 'editing',
        capture: preparedSeed.capture,
        spline: cloneSplinePath(preparedSeed.activeSpline),
        regularSplinePath: preparedSeed.regularSplinePath,
        circleSplinePath: preparedSeed.circleSplinePath,
        isCircleMode: preparedSeed.isCircleMode,
        canConvertToCircle: preparedSeed.canConvertToCircle,
        pressureCurve,
        renderBrushSnapshot: {
          ...preparedSeed.capture.brushSnapshot,
        },
        frameBounds: null,
        sampledPreviewPoints: [],
      };
      previewLastBuildAtRef.current = 0;
      primeLocalHistory(preparedSeed.activeSpline);
      commitState(nextState);
      schedulePreviewRebuild();
      return true;
    },
    [commitState, primeLocalHistory, schedulePreviewRebuild]
  );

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

      return startSessionFromSplineSeed({
        capture: captureSnapshot,
        regularSplinePath,
        circleSplinePath,
        canConvertToCircle,
        initialCircleMode: false,
      });
    },
    [closeThresholdPx, startSessionFromSplineSeed]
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
    if (current.status !== 'editing' || !current.spline) {
      return false;
    }
    if (undoStackRef.current.length <= 1) {
      void cancelSession('undo-cancel-session');
      return true;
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
  }, [cancelSession, schedulePreviewRebuild, syncHistoryVersion, updateState]);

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
      startSessionFromSplineSeed,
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
      startSessionFromSplineSeed,
      state,
      undoLocal,
      updateTransformDrag,
    ]
  );

  return result;
}
