import { useCallback, useRef, useEffect } from 'react';
import type { MutableRefObject } from 'react';
import type {
  TransformMode,
  TransformPoint,
  TransformSessionState,
  WarpState,
} from '@/types/transform';
import {
  clonePoint,
  clonePoints,
  cloneWarpState,
  computeQuadBounds,
  createTransformSnapshot,
  getTopEdgeAngleRadians,
  mapWarpByHomography,
  resolveAspectLocked,
  rotatePointsAroundPivot,
  scaleQuadFromBounds,
} from '../transformMath';
import { logGpuTransformDiag } from '../transformGpuDiag';
import { buildGpuTransformSessionDiagPayload } from './freeTransformSessionStateUtils';

interface UseFreeTransformHistoryControllerParams {
  sessionRef: MutableRefObject<TransformSessionState | null>;
  setSession: (session: TransformSessionState | null) => void;
  applyPreview: (target: TransformSessionState, quality?: 'preview' | 'commit') => boolean;
  canUseGpuProjectivePath: (target: TransformSessionState, requireCommit: boolean) => boolean;
  scheduleCpuPreview: (target: TransformSessionState) => void;
  scheduleGpuPreview: (target: TransformSessionState) => void;
  historyLimit: number;
}

export function useFreeTransformHistoryController({
  sessionRef,
  setSession,
  applyPreview,
  canUseGpuProjectivePath,
  scheduleCpuPreview,
  scheduleGpuPreview,
  historyLimit,
}: UseFreeTransformHistoryControllerParams) {
  const uiFrame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (uiFrame.current !== null) cancelAnimationFrame(uiFrame.current);
    },
    []
  );
  const applySnapshot = useCallback(
    (
      quad: TransformPoint[],
      pivot: TransformPoint,
      pushUndo: boolean,
      warp?: WarpState,
      options?: { warpAlreadyCloned?: boolean }
    ) => {
      const current = sessionRef.current;
      if (!current) return;

      let nextWarp: WarpState;
      if (warp) {
        nextWarp = options?.warpAlreadyCloned ? warp : cloneWarpState(warp);
      } else {
        nextWarp = mapWarpByHomography({
          warp: current.warp,
          sourceQuad: current.quad,
          destinationQuad: quad,
        });
      }

      const nextWarpControlPoints = clonePoints(nextWarp.anchors);
      const undoStack = pushUndo ? [...current.undoStack] : current.undoStack;
      if (pushUndo) {
        undoStack.push(
          createTransformSnapshot({
            quad,
            warp: nextWarp,
            warpControlPoints: nextWarpControlPoints,
            pivot,
            modeLock: current.modeLock,
          })
        );
        while (undoStack.length > historyLimit) undoStack.shift();
      }
      const nextSession: TransformSessionState = {
        ...current,
        quad: clonePoints(quad),
        warp: nextWarp,
        warpControlPoints: nextWarpControlPoints,
        pivot: clonePoint(pivot),
        undoStack,
        redoStack: pushUndo ? [] : current.redoStack,
      };
      sessionRef.current = nextSession;
      const pivotOnly =
        quad.every((p, i) => p.x === current.quad[i]?.x && p.y === current.quad[i]?.y) &&
        (pivot.x !== current.pivot.x || pivot.y !== current.pivot.y);
      if (pushUndo || pivotOnly || typeof requestAnimationFrame === 'undefined') {
        if (uiFrame.current !== null) cancelAnimationFrame(uiFrame.current);
        uiFrame.current = null;
        setSession(nextSession);
      } else if (uiFrame.current === null) {
        uiFrame.current = requestAnimationFrame(() => {
          uiFrame.current = null;
          const latest = sessionRef.current;
          if (latest?.sessionId === current.sessionId) setSession(latest);
        });
      }
      logGpuTransformDiag('FreeTransform', 'applySnapshot', {
        pushUndo,
        undoDepth: nextSession.undoStack.length,
        redoDepth: nextSession.redoStack.length,
        ...buildGpuTransformSessionDiagPayload(nextSession),
      });
      if (!pushUndo) {
        if (canUseGpuProjectivePath(nextSession, false)) {
          logGpuTransformDiag('FreeTransform', 'applySnapshot:schedule-gpu-preview', {
            ...buildGpuTransformSessionDiagPayload(nextSession),
          });
          scheduleGpuPreview(nextSession);
        } else {
          logGpuTransformDiag('FreeTransform', 'applySnapshot:schedule-cpu-preview', {
            ...buildGpuTransformSessionDiagPayload(nextSession),
          });
          scheduleCpuPreview(nextSession);
        }
      } else {
        logGpuTransformDiag('FreeTransform', 'applySnapshot:apply-preview-immediate', {
          pushUndo,
          ...buildGpuTransformSessionDiagPayload(nextSession),
        });
        applyPreview(nextSession);
      }
    },
    [
      applyPreview,
      canUseGpuProjectivePath,
      historyLimit,
      scheduleCpuPreview,
      scheduleGpuPreview,
      sessionRef,
      setSession,
    ]
  );

  const handleLocalUndo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.undoStack.length <= 1) return false;
    const undoStack = [...current.undoStack];
    const prev = undoStack[undoStack.length - 2];
    if (!prev) return false;
    const redoStack = [
      ...current.redoStack,
      createTransformSnapshot({
        quad: current.quad,
        warp: current.warp,
        warpControlPoints: current.warp.anchors,
        pivot: current.pivot,
        modeLock: current.modeLock,
      }),
    ];
    undoStack.pop();
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(prev.quad),
      warp: cloneWarpState(prev.warp),
      warpControlPoints: clonePoints(prev.warpControlPoints ?? prev.warp.anchors),
      pivot: clonePoint(prev.pivot),
      modeLock: prev.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview, sessionRef, setSession]);

  const handleLocalRedo = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.redoStack.length <= 0) return false;
    const redoStack = [...current.redoStack];
    const next = redoStack.pop();
    if (!next) return false;
    const undoStack = [...current.undoStack, next];
    const nextSession: TransformSessionState = {
      ...current,
      quad: clonePoints(next.quad),
      warp: cloneWarpState(next.warp),
      warpControlPoints: clonePoints(next.warpControlPoints ?? next.warp.anchors),
      pivot: clonePoint(next.pivot),
      modeLock: next.modeLock,
      undoStack,
      redoStack,
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    applyPreview(nextSession);
    return true;
  }, [applyPreview, sessionRef, setSession]);

  const setModeLock = useCallback(
    (mode: TransformMode) => {
      const current = sessionRef.current;
      if (!current) return;
      const nextSession: TransformSessionState = { ...current, modeLock: mode };
      sessionRef.current = nextSession;
      setSession(nextSession);
    },
    [sessionRef, setSession]
  );

  const setLinkEnabled = useCallback(
    (enabled: boolean) => {
      const current = sessionRef.current;
      if (!current) return;
      const nextSession: TransformSessionState = { ...current, linkEnabled: enabled };
      sessionRef.current = nextSession;
      setSession(nextSession);
    },
    [sessionRef, setSession]
  );

  const updateProperties = useCallback(
    (next: { x?: number; y?: number; width?: number; height?: number; angleDeg?: number }) => {
      const current = sessionRef.current;
      if (!current) return;
      const currentBounds = computeQuadBounds(current.quad);
      const nextBounds = {
        x: next.x ?? currentBounds.x,
        y: next.y ?? currentBounds.y,
        width: Math.max(1, next.width ?? currentBounds.width),
        height: Math.max(1, next.height ?? currentBounds.height),
      };

      let nextQuad = scaleQuadFromBounds({
        quad: current.quad,
        nextBounds,
        preserveAspect: resolveAspectLocked(current.linkEnabled, false),
      });
      if (typeof next.angleDeg === 'number' && Number.isFinite(next.angleDeg)) {
        const currentDeg = (getTopEdgeAngleRadians(nextQuad) * 180) / Math.PI;
        const delta = ((next.angleDeg - currentDeg) * Math.PI) / 180;
        nextQuad = rotatePointsAroundPivot(nextQuad, current.pivot, delta);
      }
      applySnapshot(nextQuad, current.pivot, true);
    },
    [applySnapshot, sessionRef]
  );

  const rotateByDegrees = useCallback(
    (deltaDeg: number) => {
      if (!Number.isFinite(deltaDeg)) return;
      const current = sessionRef.current;
      if (!current) return;
      const delta = (deltaDeg * Math.PI) / 180;
      const nextQuad = rotatePointsAroundPivot(current.quad, current.pivot, delta);
      applySnapshot(nextQuad, current.pivot, true);
    },
    [applySnapshot, sessionRef]
  );

  const flipHorizontal = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    const pivotX = current.pivot.x;
    const nextQuad = current.quad.map((point) => ({
      x: pivotX * 2 - point.x,
      y: point.y,
    }));
    applySnapshot(nextQuad, current.pivot, true);
  }, [applySnapshot, sessionRef]);

  const flipVertical = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    const pivotY = current.pivot.y;
    const nextQuad = current.quad.map((point) => ({
      x: point.x,
      y: pivotY * 2 - point.y,
    }));
    applySnapshot(nextQuad, current.pivot, true);
  }, [applySnapshot, sessionRef]);

  return {
    applySnapshot,
    flipHorizontal,
    flipVertical,
    handleLocalRedo,
    handleLocalUndo,
    rotateByDegrees,
    setLinkEnabled,
    setModeLock,
    updateProperties,
  };
}
