import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { SelectionPoint } from '@/stores/selection';
import { useSelectionStore } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';
import type { TransformHandleKind } from '../transformMath';
import type { BrushRenderConfig } from '../useBrushRenderer';
import { StrokeSplineOverlay } from '../StrokeSplineOverlay';
import {
  logLassoSplineSessionReady,
  logLassoSplineSessionRejected,
  logLassoSplineSessionStart,
} from '../selectionLassoHoldTrace';
import {
  clampPolygonSides,
  createEllipseSplineFromSelectionPath,
  createPolygonSplineFromSelectionPath,
  createStrokeSplineSeedFromSelectionSpline,
  sampleSelectionPathFromSpline,
} from './lassoSplineUtils';
import {
  fitClosedSelectionPathToSemanticSpline,
  updateSplineAnchorKind,
} from './lassoSplineAnchorSemantics';
import { deleteSplineAnchor } from './splineAnchorEditing';
import {
  cloneSelectionPath,
  deriveLassoSplineSessionState,
  IDLE_LASSO_SPLINE_SESSION_STATE,
  type LassoSplineSessionState,
} from './lassoSplineSessionState';
import {
  cloneSplinePath,
  getFrameCenter,
  resolveScaledFrameBounds,
  rotateSplinePath,
  transformSplinePathFromFrame,
  translateSplinePath,
} from './splineTransformUtils';
import {
  areSplinePathsEqual,
  shouldSuspendAutoCommitForToolSwitch,
} from './useLastStrokeSplineSessionHelpers';
import type {
  LastStrokeSplineSeed,
  SplineFrameBounds,
  SplinePathModel,
  SplineTransformCorner,
} from './types';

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

interface PolygonDragState {
  baseSides: number;
  sourcePath: SelectionPoint[];
  regular: boolean;
  changed: boolean;
}

interface UseCanvasLassoSplineSessionParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  displayScale: number;
  offsetX: number;
  offsetY: number;
  commitLabel: string;
  cancelLabel: string;
  circleLabel: string;
  polygonLabel: string;
  toStrokeLabel: string;
  suspendAutoCommitForTemporaryEyedropper?: boolean;
  getBrushConfig: () => BrushRenderConfig;
  commitSelectionPath: (path: SelectionPoint[]) => Promise<boolean> | boolean;
  restoreCreationPath: (path: SelectionPoint[]) => void;
  cancelCreationPath: () => void;
  switchToBrushTool: () => void;
  startStrokeSplineSessionFromSeed?: (seed: LastStrokeSplineSeed) => Promise<boolean> | boolean;
}

interface UseCanvasLassoSplineSessionResult {
  overlay: ReactNode;
  canLocalUndo: boolean;
  canLocalRedo: boolean;
  hoverHandle: TransformHandleKind;
  startSessionFromCreation: (path: SelectionPoint[]) => Promise<boolean>;
  undoLocal: () => boolean;
  redoLocal: () => boolean;
  isEditingActive: () => boolean;
}

const PREVIEW_MAX_FPS = 30;
const PREVIEW_MIN_INTERVAL_MS = 1000 / PREVIEW_MAX_FPS;
const LOCAL_HISTORY_LIMIT = 200;
const POLYGON_DRAG_STEP_PX = 18;

export function useCanvasLassoSplineSession({
  activeLayerId,
  currentTool,
  displayScale,
  offsetX,
  offsetY,
  commitLabel,
  cancelLabel,
  circleLabel,
  polygonLabel,
  toStrokeLabel,
  suspendAutoCommitForTemporaryEyedropper = false,
  getBrushConfig,
  commitSelectionPath,
  restoreCreationPath,
  cancelCreationPath,
  switchToBrushTool,
  startStrokeSplineSessionFromSeed,
}: UseCanvasLassoSplineSessionParams): UseCanvasLassoSplineSessionResult {
  const [state, setState] = useState<LassoSplineSessionState>(IDLE_LASSO_SPLINE_SESSION_STATE);
  const [, setHistoryVersion] = useState(0);
  const [hoverHandle, setHoverHandle] = useState<TransformHandleKind>('none');

  const stateRef = useRef<LassoSplineSessionState>(IDLE_LASSO_SPLINE_SESSION_STATE);
  const previewRafRef = useRef<number | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewDirtyRef = useRef(false);
  const previewRunningRef = useRef(false);
  const previewLastBuildAtRef = useRef(0);
  const transformDragRef = useRef<TransformDragState | null>(null);
  const polygonDragRef = useRef<PolygonDragState | null>(null);
  const undoStackRef = useRef<SplinePathModel[]>([]);
  const redoStackRef = useRef<SplinePathModel[]>([]);

  const commitState = useCallback((nextState: LassoSplineSessionState) => {
    const derivedState = deriveLassoSplineSessionState(nextState);
    stateRef.current = derivedState;
    setState(derivedState);
  }, []);

  const updateState = useCallback(
    (updater: (prev: LassoSplineSessionState) => LassoSplineSessionState) => {
      setState((prev) => {
        const next = deriveLassoSplineSessionState(updater(prev));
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
    polygonDragRef.current = null;
    clearLocalHistory();
    commitState(IDLE_LASSO_SPLINE_SESSION_STATE);
  }, [clearLocalHistory, commitState]);

  const rebuildPreviewNow = useCallback(() => {
    const current = stateRef.current;
    if (current.status === 'idle' || !current.spline) {
      return;
    }

    const previewPath = sampleSelectionPathFromSpline(current.spline);
    useSelectionStore.setState((selectionState) => {
      if (!selectionState.isCreating) {
        return selectionState;
      }
      return {
        ...selectionState,
        creationPoints: cloneSelectionPath(previewPath),
        previewPoint: null,
      };
    });

    updateState((prev) => {
      if (prev.status === 'idle') return prev;
      return {
        ...prev,
        previewPath,
      };
    });
  }, [updateState]);

  const flushPreviewRebuild = useCallback(() => {
    if (previewRunningRef.current) return;
    previewRunningRef.current = true;

    const run = () => {
      previewDirtyRef.current = false;
      previewLastBuildAtRef.current = performance.now();
      rebuildPreviewNow();
      previewRunningRef.current = false;
      if (previewDirtyRef.current) {
        flushPreviewRebuild();
      }
    };

    const elapsed = performance.now() - previewLastBuildAtRef.current;
    if (elapsed >= PREVIEW_MIN_INTERVAL_MS) {
      if (previewRafRef.current !== null) {
        cancelAnimationFrame(previewRafRef.current);
        previewRafRef.current = null;
      }
      previewRafRef.current = requestAnimationFrame(() => {
        previewRafRef.current = null;
        run();
      });
      return;
    }

    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
    }
    previewTimerRef.current = window.setTimeout(
      () => {
        previewTimerRef.current = null;
        if (previewRafRef.current !== null) {
          cancelAnimationFrame(previewRafRef.current);
        }
        previewRafRef.current = requestAnimationFrame(() => {
          previewRafRef.current = null;
          run();
        });
      },
      Math.max(0, PREVIEW_MIN_INTERVAL_MS - elapsed)
    );
  }, [rebuildPreviewNow]);

  const schedulePreviewRebuild = useCallback(() => {
    previewDirtyRef.current = true;
    flushPreviewRebuild();
  }, [flushPreviewRebuild]);

  const applySplinePath = useCallback(
    (mutator: (path: SplinePathModel) => SplinePathModel): boolean => {
      const current = stateRef.current;
      if (current.status !== 'editing' || !current.spline) {
        return false;
      }

      const draft = cloneSplinePath(current.spline);
      const nextPath = mutator(draft);
      if (areSplinePathsEqual(current.spline, nextPath)) {
        return false;
      }

      commitState({
        ...current,
        spline: nextPath,
      });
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
        if (anchor.kind !== 'smooth') {
          return path;
        }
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

  const commitAnchorMutation = useCallback(
    (mutator: (spline: SplinePathModel) => SplinePathModel | null): boolean => {
      const current = stateRef.current;
      if (current.status !== 'editing' || !current.spline) {
        return false;
      }
      const nextSpline = mutator(current.spline);
      if (!nextSpline || areSplinePathsEqual(current.spline, nextSpline)) {
        return false;
      }
      commitState({ ...current, spline: nextSpline });
      schedulePreviewRebuild();
      return pushLocalSnapshot(nextSpline);
    },
    [commitState, pushLocalSnapshot, schedulePreviewRebuild]
  );
  const setAnchorKind = useCallback(
    (anchorId: string, kind: 'smooth' | 'corner') =>
      commitAnchorMutation((spline) => updateSplineAnchorKind(spline, anchorId, kind)),
    [commitAnchorMutation]
  );
  const deleteAnchor = useCallback(
    (anchorId: string) => commitAnchorMutation((spline) => deleteSplineAnchor(spline, anchorId)),
    [commitAnchorMutation]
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
      commitState({
        ...current,
        spline: nextSpline,
      });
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

  const finalizePendingEdit = useCallback((): boolean => {
    const current = stateRef.current;
    if (current.status !== 'editing' || !current.spline) {
      return false;
    }
    return pushLocalSnapshot(current.spline);
  }, [pushLocalSnapshot]);

  const applyDerivedSpline = useCallback(
    (
      deriveSpline: (path: SelectionPoint[]) => SplinePathModel | null,
      options?: {
        pushHistory?: boolean;
        polygonSides?: number;
        polygonRegular?: boolean;
        sourcePath?: SelectionPoint[];
      }
    ): boolean => {
      const current = stateRef.current;
      if (current.status !== 'editing') {
        return false;
      }
      const sourcePath =
        options?.sourcePath ??
        (current.previewPath.length >= 3
          ? current.previewPath
          : (current.sourcePath ?? sampleSelectionPathFromSpline(current.spline!)));
      const nextSpline = deriveSpline(sourcePath);
      if (!nextSpline) {
        return false;
      }

      commitState({
        ...current,
        spline: nextSpline,
        polygonSides: options?.polygonSides ?? current.polygonSides,
        polygonRegular: options?.polygonRegular ?? current.polygonRegular,
      });
      schedulePreviewRebuild();
      if (options?.pushHistory !== false) {
        pushLocalSnapshot(nextSpline);
      }
      return true;
    },
    [commitState, pushLocalSnapshot, schedulePreviewRebuild]
  );

  const convertToCircle = useCallback(
    (perfectCircle: boolean): boolean => {
      return applyDerivedSpline(
        (path) => createEllipseSplineFromSelectionPath(path, perfectCircle),
        {
          polygonRegular: false,
        }
      );
    },
    [applyDerivedSpline]
  );

  const convertToPolygon = useCallback(
    (
      sides: number,
      regular: boolean,
      pushHistory = true,
      sourcePath?: SelectionPoint[]
    ): boolean => {
      const safeSides = clampPolygonSides(sides);
      return applyDerivedSpline(
        (path) => createPolygonSplineFromSelectionPath(path, safeSides, regular),
        {
          pushHistory,
          polygonSides: safeSides,
          polygonRegular: regular,
          sourcePath,
        }
      );
    },
    [applyDerivedSpline]
  );

  const beginPolygonDrag = useCallback(() => {
    const current = stateRef.current;
    const sourcePath =
      current.previewPath.length >= 3
        ? cloneSelectionPath(current.previewPath)
        : cloneSelectionPath(current.sourcePath ?? sampleSelectionPathFromSpline(current.spline!));
    polygonDragRef.current = {
      baseSides: current.polygonSides,
      sourcePath,
      regular: current.polygonRegular,
      changed: false,
    };
  }, []);

  const updatePolygonDrag = useCallback(
    (deltaX: number, regular: boolean) => {
      const drag = polygonDragRef.current;
      if (!drag) {
        return false;
      }
      const nextSides = clampPolygonSides(
        drag.baseSides + Math.round(deltaX / POLYGON_DRAG_STEP_PX)
      );
      const nextRegular = drag.regular || regular;
      const changed = convertToPolygon(nextSides, nextRegular, false, drag.sourcePath);
      drag.regular = nextRegular;
      drag.changed = drag.changed || changed;
      return changed;
    },
    [convertToPolygon]
  );

  const finishPolygonDrag = useCallback(() => {
    const drag = polygonDragRef.current;
    polygonDragRef.current = null;
    if (drag?.changed) {
      finalizePendingEdit();
    }
  }, [finalizePendingEdit]);

  const cancelSession = useCallback(
    async (_reason: string = 'manual'): Promise<boolean> => {
      const current = stateRef.current;
      if (current.status === 'idle' || !current.sourcePath) {
        return false;
      }
      restoreCreationPath(current.sourcePath);
      clearSessionState();
      return true;
    },
    [clearSessionState, restoreCreationPath]
  );

  const commitSession = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (current.status !== 'editing' || !current.spline) {
      return false;
    }
    const previewPath =
      current.previewPath.length >= 3
        ? current.previewPath
        : sampleSelectionPathFromSpline(current.spline);

    updateState((prev) => {
      if (prev.status !== 'editing') return prev;
      return {
        ...prev,
        status: 'applying',
        previewPath,
      };
    });

    const committed = await Promise.resolve(commitSelectionPath(previewPath));
    if (committed) {
      clearSessionState();
      return true;
    }

    updateState((prev) => {
      if (prev.status === 'idle') return prev;
      return {
        ...prev,
        status: 'editing',
      };
    });
    schedulePreviewRebuild();
    return false;
  }, [clearSessionState, commitSelectionPath, schedulePreviewRebuild, updateState]);

  const convertToStrokeSpline = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (
      current.status !== 'editing' ||
      !current.spline ||
      !activeLayerId ||
      !startStrokeSplineSessionFromSeed
    ) {
      return false;
    }

    const seed = createStrokeSplineSeedFromSelectionSpline({
      spline: current.spline,
      brushSnapshot: getBrushConfig(),
      layerId: activeLayerId,
    });

    updateState((prev) => {
      if (prev.status !== 'editing') return prev;
      return {
        ...prev,
        status: 'applying',
      };
    });

    cancelCreationPath();
    switchToBrushTool();
    const started = await Promise.resolve(startStrokeSplineSessionFromSeed(seed));
    if (started) {
      clearSessionState();
      return true;
    }

    restoreCreationPath(current.sourcePath ?? []);
    updateState((prev) => {
      if (prev.status === 'idle') {
        return {
          ...current,
          status: 'editing',
        };
      }
      return {
        ...prev,
        status: 'editing',
      };
    });
    schedulePreviewRebuild();
    return false;
  }, [
    activeLayerId,
    cancelCreationPath,
    clearSessionState,
    getBrushConfig,
    restoreCreationPath,
    schedulePreviewRebuild,
    startStrokeSplineSessionFromSeed,
    switchToBrushTool,
    updateState,
  ]);

  const startSessionFromCreation = useCallback(
    async (path: SelectionPoint[]): Promise<boolean> => {
      const first = path[0] ?? null;
      const last = path[path.length - 1] ?? null;
      logLassoSplineSessionStart({
        point_count: path.length,
        first_x: first?.x ?? null,
        first_y: first?.y ?? null,
        last_x: last?.x ?? null,
        last_y: last?.y ?? null,
        endpoint_distance_px: first && last ? Math.hypot(last.x - first.x, last.y - first.y) : null,
      });
      const spline = fitClosedSelectionPathToSemanticSpline(path);
      if (!spline) {
        logLassoSplineSessionRejected({
          reason: 'fit-failed',
          point_count: path.length,
        });
        return false;
      }

      const sourcePath = cloneSelectionPath(path);
      const previewPath = sampleSelectionPathFromSpline(spline);
      const nextState: LassoSplineSessionState = {
        status: 'editing',
        sourcePath,
        previewPath,
        spline,
        frameBounds: null,
        polygonSides: 6,
        polygonRegular: false,
      };
      previewLastBuildAtRef.current = 0;
      primeLocalHistory(spline);
      commitState(nextState);
      useSelectionStore.setState((selectionState) => {
        if (!selectionState.isCreating) {
          return selectionState;
        }
        return {
          ...selectionState,
          creationPoints: cloneSelectionPath(previewPath),
          previewPoint: null,
        };
      });
      logLassoSplineSessionReady({
        source_point_count: sourcePath.length,
        preview_point_count: previewPath.length,
        anchor_count: spline.anchors.length,
        closed: spline.closed,
      });
      schedulePreviewRebuild();
      return true;
    },
    [commitState, primeLocalHistory, schedulePreviewRebuild]
  );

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
      return {
        ...prev,
        spline: cloneSplinePath(previous),
      };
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
      return {
        ...prev,
        spline: cloneSplinePath(next),
      };
    });
    schedulePreviewRebuild();
    return true;
  }, [schedulePreviewRebuild, syncHistoryVersion, updateState]);

  const isEditingActive = useCallback(() => stateRef.current.status !== 'idle', []);

  useEffect(() => {
    const current = stateRef.current;
    if (current.status !== 'editing') {
      return;
    }
    if (currentTool !== 'lasso') {
      if (
        shouldSuspendAutoCommitForToolSwitch(currentTool, suspendAutoCommitForTemporaryEyedropper)
      ) {
        return;
      }
      void commitSession();
    }
  }, [commitSession, currentTool, suspendAutoCommitForTemporaryEyedropper]);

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

  const overlay = useMemo(() => {
    if (state.status === 'idle' || !state.spline) {
      return null;
    }

    return (
      <StrokeSplineOverlay
        spline={state.spline}
        frameBounds={state.frameBounds}
        status={state.status}
        scale={displayScale}
        offsetX={offsetX}
        offsetY={offsetY}
        commitLabel={commitLabel}
        cancelLabel={cancelLabel}
        closedLabel=""
        circleLabel={circleLabel}
        isCircleMode={false}
        canConvertToCircle={false}
        showClosedToggle={false}
        onCommit={() => {
          void commitSession();
        }}
        onCancel={() => {
          void cancelSession('manual');
        }}
        onClosedChange={() => {}}
        onCircleModeChange={() => {}}
        onCircleAction={(perfectCircle) => {
          convertToCircle(perfectCircle);
        }}
        polygonLabel={polygonLabel}
        onPolygonAction={(regular) => {
          convertToPolygon(state.polygonSides, regular);
        }}
        onBeginPolygonDrag={beginPolygonDrag}
        onUpdatePolygonDrag={(deltaX, regular) => {
          updatePolygonDrag(deltaX, regular);
        }}
        onFinishPolygonDrag={finishPolygonDrag}
        toStrokeLabel={toStrokeLabel}
        onToStroke={() => {
          void convertToStrokeSpline();
        }}
        onBeginTransformDrag={beginTransformDrag}
        onUpdateTransformDrag={updateTransformDrag}
        onFinishTransformDrag={finishTransformDrag}
        onMoveAnchor={moveAnchor}
        onMoveHandle={moveHandle}
        onSetAnchorKind={setAnchorKind}
        onDeleteAnchor={deleteAnchor}
        onEditComplete={finalizePendingEdit}
        onHoverHandleChange={setHoverHandle}
      />
    );
  }, [
    beginPolygonDrag,
    beginTransformDrag,
    cancelLabel,
    cancelSession,
    circleLabel,
    commitLabel,
    commitSession,
    convertToCircle,
    convertToPolygon,
    convertToStrokeSpline,
    displayScale,
    finalizePendingEdit,
    finishPolygonDrag,
    finishTransformDrag,
    moveAnchor,
    moveHandle,
    offsetX,
    offsetY,
    polygonLabel,
    deleteAnchor,
    setAnchorKind,
    state,
    toStrokeLabel,
    updatePolygonDrag,
    updateTransformDrag,
  ]);

  return {
    overlay,
    canLocalUndo: undoStackRef.current.length > 1,
    canLocalRedo: redoStackRef.current.length > 0,
    hoverHandle,
    startSessionFromCreation,
    undoLocal,
    redoLocal,
    isEditingActive,
  };
}
