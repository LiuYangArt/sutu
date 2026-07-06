import type React from 'react';
import { useCallback, useRef } from 'react';
import { executeCommandById } from '@/commands/runtime';
import { useSettingsStore } from '@/stores/settings';
import { useViewportStore } from '@/stores/viewport';
import { clampSkyspherePitch } from './skysphereProjection';

const SKYSPHERE_ORBIT_SENSITIVITY = 0.006;

type RightPointerGestureOutcome = 'none' | 'click' | 'drag';

interface RightPointerGestureSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  latestClientX: number;
  latestClientY: number;
  movedBeyondClickTolerance: boolean;
  dragging: boolean;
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
}) {
  const { canOrbitSkysphere, openContextMenu } = params;
  const sessionRef = useRef<RightPointerGestureSession | null>(null);
  const suppressContextMenuRef = useRef(false);

  const begin = useCallback((event: React.PointerEvent<HTMLDivElement>): boolean => {
    if (event.button !== 2) return false;
    sessionRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      latestClientX: event.clientX,
      latestClientY: event.clientY,
      movedBeyondClickTolerance: false,
      dragging: false,
    };
    return true;
  }, []);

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
        session.dragging =
          canOrbitSkysphere && dispatchPointerGestureCommand('view.skysphereOrbit');
      }
      if (session.dragging) {
        rotateSkysphereCameraByClientDelta(
          event.clientX - session.latestClientX,
          event.clientY - session.latestClientY
        );
        suppressContextMenuRef.current = true;
      }
      session.latestClientX = event.clientX;
      session.latestClientY = event.clientY;
      return session.dragging;
    },
    [canOrbitSkysphere]
  );

  const end = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): RightPointerGestureOutcome => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return 'none';
      sessionRef.current = null;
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
    [openContextMenu]
  );

  const cancel = useCallback((pointerId: number): boolean => {
    const session = sessionRef.current;
    if (!session || session.pointerId !== pointerId) return false;
    sessionRef.current = null;
    if (session.dragging) {
      suppressContextMenuRef.current = true;
    }
    return session.dragging;
  }, []);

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
