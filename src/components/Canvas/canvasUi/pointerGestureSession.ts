import type React from 'react';
import { useCallback, useRef } from 'react';
import { executeCommandById } from '@/commands/runtime';
import { useSettingsStore } from '@/stores/settings';
import { useViewportStore } from '@/stores/viewport';
import type { TemporaryLassoMode } from '../selectionHandlerTypes';
import { clampSkyspherePitch } from './skysphereProjection';

const SKYSPHERE_ORBIT_SENSITIVITY = 0.006;

type RightPointerGestureOutcome = 'none' | 'click' | 'drag';
type RightPointerDragAction = 'skysphereOrbit' | 'temporaryLasso';

interface CanvasPoint {
  x: number;
  y: number;
}

interface RightPointerGestureSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  latestClientX: number;
  latestClientY: number;
  movedBeyondClickTolerance: boolean;
  dragging: boolean;
  dragAction: RightPointerDragAction | null;
  lassoMode: TemporaryLassoMode | null;
  startCanvasPoint: CanvasPoint | null;
}

function getDistancePx(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function isSkysphereOrbitPointerGestureAvailable(): boolean {
  return useViewportStore.getState().skysphereViewMode === 'sphere';
}

export function dispatchPointerGestureCommand(commandId: string): boolean {
  return executeCommandById(commandId, 'pointerGesture');
}

export function rotateSkysphereCameraByClientDelta(deltaX: number, deltaY: number): void {
  useViewportStore.getState().setSkysphereCamera((current) => ({
    ...current,
    yaw: current.yaw + deltaX * SKYSPHERE_ORBIT_SENSITIVITY,
    pitch: clampSkyspherePitch(current.pitch + deltaY * SKYSPHERE_ORBIT_SENSITIVITY),
  }));
}

export function useRightPointerGestureSession(params: {
  canOrbitSkysphere: boolean;
  openContextMenu: (x: number, y: number) => void;
  resolveTemporaryLassoMode?: (
    event: React.PointerEvent<HTMLDivElement>
  ) => TemporaryLassoMode | null;
  eventToCanvasPoint?: (event: React.PointerEvent<HTMLDivElement>) => CanvasPoint | null;
  beginTemporaryLasso?: (
    point: CanvasPoint,
    mode: TemporaryLassoMode,
    event: React.PointerEvent<HTMLDivElement>
  ) => boolean;
  moveTemporaryLasso?: (point: CanvasPoint, event: React.PointerEvent<HTMLDivElement>) => void;
  endTemporaryLasso?: (point: CanvasPoint, event: React.PointerEvent<HTMLDivElement>) => void;
  cancelTemporaryLasso?: () => void;
}) {
  const {
    canOrbitSkysphere,
    openContextMenu,
    resolveTemporaryLassoMode,
    eventToCanvasPoint,
    beginTemporaryLasso,
    moveTemporaryLasso,
    endTemporaryLasso,
    cancelTemporaryLasso,
  } = params;
  const sessionRef = useRef<RightPointerGestureSession | null>(null);
  const suppressContextMenuRef = useRef(false);

  const startTemporaryLasso = useCallback(
    (session: RightPointerGestureSession, event: React.PointerEvent<HTMLDivElement>): boolean => {
      const mode = session.lassoMode ?? resolveTemporaryLassoMode?.(event) ?? null;
      const point = session.startCanvasPoint ?? eventToCanvasPoint?.(event) ?? null;
      if (!mode || !point || !beginTemporaryLasso) return false;
      if (!beginTemporaryLasso(point, mode, event)) return false;
      session.dragging = true;
      session.dragAction = 'temporaryLasso';
      session.lassoMode = mode;
      suppressContextMenuRef.current = true;
      return true;
    },
    [beginTemporaryLasso, eventToCanvasPoint, resolveTemporaryLassoMode]
  );

  const begin = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): boolean => {
      if (event.button !== 2) return false;
      const lassoMode = canOrbitSkysphere ? null : (resolveTemporaryLassoMode?.(event) ?? null);
      const session: RightPointerGestureSession = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        latestClientX: event.clientX,
        latestClientY: event.clientY,
        movedBeyondClickTolerance: false,
        dragging: false,
        dragAction: null,
        lassoMode,
        startCanvasPoint: lassoMode ? (eventToCanvasPoint?.(event) ?? null) : null,
      };
      sessionRef.current = session;
      if (lassoMode === 'polygonal') {
        startTemporaryLasso(session, event);
      }
      return true;
    },
    [canOrbitSkysphere, resolveTemporaryLassoMode, startTemporaryLasso]
  );

  const move = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): boolean => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return false;
      const distance = getDistancePx(
        { x: event.clientX, y: event.clientY },
        { x: session.startClientX, y: session.startClientY }
      );
      const clickTolerancePx = useSettingsStore.getState().general.rightClickDragThresholdPx;
      if (!session.movedBeyondClickTolerance && distance > clickTolerancePx) {
        session.movedBeyondClickTolerance = true;
        if (canOrbitSkysphere && dispatchPointerGestureCommand('view.skysphereOrbit')) {
          session.dragging = true;
          session.dragAction = 'skysphereOrbit';
        } else if (!session.dragging) {
          startTemporaryLasso(session, event);
        }
      }
      if (session.dragAction === 'skysphereOrbit') {
        rotateSkysphereCameraByClientDelta(
          event.clientX - session.latestClientX,
          event.clientY - session.latestClientY
        );
        suppressContextMenuRef.current = true;
      } else if (session.dragAction === 'temporaryLasso') {
        const point = eventToCanvasPoint?.(event) ?? null;
        if (point) {
          moveTemporaryLasso?.(point, event);
        }
        suppressContextMenuRef.current = true;
      }
      session.latestClientX = event.clientX;
      session.latestClientY = event.clientY;
      return session.dragging;
    },
    [canOrbitSkysphere, eventToCanvasPoint, moveTemporaryLasso, startTemporaryLasso]
  );

  const end = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): RightPointerGestureOutcome => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return 'none';
      sessionRef.current = null;
      if (session.dragAction === 'temporaryLasso') {
        const point = eventToCanvasPoint?.(event) ?? null;
        if (point) {
          endTemporaryLasso?.(point, event);
        }
        suppressContextMenuRef.current = true;
        return 'drag';
      }
      if (session.dragging) {
        suppressContextMenuRef.current = true;
        return 'drag';
      }
      if (!session.movedBeyondClickTolerance) {
        suppressContextMenuRef.current = true;
        if (dispatchPointerGestureCommand('canvas.contextMenu')) {
          openContextMenu(event.clientX, event.clientY);
        }
        return 'click';
      }
      return 'none';
    },
    [endTemporaryLasso, eventToCanvasPoint, openContextMenu]
  );

  const cancel = useCallback(
    (pointerId: number): boolean => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== pointerId) return false;
      sessionRef.current = null;
      if (session.dragAction === 'temporaryLasso') {
        cancelTemporaryLasso?.();
        suppressContextMenuRef.current = true;
        return true;
      }
      if (session.dragging) {
        suppressContextMenuRef.current = true;
      }
      return session.dragging;
    },
    [cancelTemporaryLasso]
  );

  const consumeSuppressContextMenu = useCallback((): boolean => {
    const suppress = suppressContextMenuRef.current;
    suppressContextMenuRef.current = false;
    return suppress;
  }, []);

  return {
    begin,
    move,
    end,
    cancel,
    consumeSuppressContextMenu,
  };
}
