import type React from 'react';
import { useCallback, useRef } from 'react';
import { executeCommandById } from '@/commands/runtime';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import {
  BRUSH_SIZE_SLIDER_CONFIG,
  countToSliderProgress,
  sliderProgressToValue,
} from '@/utils/sliderScales';
import type {
  CanvasPoint,
  TemporaryLassoMode,
  TemporaryLassoPointerHandlers,
} from '../selectionHandlerTypes';
import { clampSkyspherePitch } from './skysphereProjection';

const SKYSPHERE_ORBIT_SENSITIVITY = 0.006;
const BRUSH_ADJUST_SIZE_PROGRESS_SENSITIVITY = 1 / 400;
const BRUSH_ADJUST_OPACITY_SENSITIVITY = 0.005;
const BRUSH_ADJUST_SIZE_MIN = 1;
const BRUSH_ADJUST_SIZE_MAX = 1000;

type RightPointerGestureOutcome = 'none' | 'click' | 'drag';
type RightPointerDragAction = 'skysphereOrbit' | 'temporaryLasso' | 'brushParameterAdjust';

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
  startSize: number;
  startOpacity: number;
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

export function calculateBrushSizeFromRightDragDelta(startSize: number, deltaX: number): number {
  const startSizeProgress = countToSliderProgress(
    startSize,
    BRUSH_ADJUST_SIZE_MIN,
    BRUSH_ADJUST_SIZE_MAX,
    BRUSH_SIZE_SLIDER_CONFIG
  );
  const nextSizeProgress = startSizeProgress + deltaX * BRUSH_ADJUST_SIZE_PROGRESS_SENSITIVITY;
  return sliderProgressToValue(
    nextSizeProgress,
    BRUSH_ADJUST_SIZE_MIN,
    BRUSH_ADJUST_SIZE_MAX,
    1,
    BRUSH_SIZE_SLIDER_CONFIG
  );
}

export function useRightPointerGestureSession(
  params: {
    canOrbitSkysphere: boolean;
    openContextMenu: (x: number, y: number) => void;
  } & TemporaryLassoPointerHandlers
) {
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

  const startBrushParameterAdjust = useCallback((session: RightPointerGestureSession): boolean => {
    const toolState = useToolStore.getState();
    if (toolState.currentTool !== 'brush' && toolState.currentTool !== 'eraser') return false;

    const { rightClickDragAdjustBrushSizeEnabled, rightClickDragAdjustBrushOpacityEnabled } =
      useSettingsStore.getState().general;
    if (!rightClickDragAdjustBrushSizeEnabled && !rightClickDragAdjustBrushOpacityEnabled) {
      return false;
    }

    session.startSize = toolState.getCurrentSize();
    session.startOpacity = toolState.brushOpacity;
    session.dragging = true;
    session.dragAction = 'brushParameterAdjust';
    suppressContextMenuRef.current = true;
    return true;
  }, []);

  const updateBrushParameterAdjust = useCallback(
    (session: RightPointerGestureSession, event: React.PointerEvent<HTMLDivElement>): void => {
      const deltaX = event.clientX - session.startClientX;
      const deltaY = event.clientY - session.startClientY;
      const toolStore = useToolStore.getState();
      const { rightClickDragAdjustBrushSizeEnabled, rightClickDragAdjustBrushOpacityEnabled } =
        useSettingsStore.getState().general;

      if (rightClickDragAdjustBrushSizeEnabled) {
        toolStore.setCurrentSize(calculateBrushSizeFromRightDragDelta(session.startSize, deltaX));
      }
      if (rightClickDragAdjustBrushOpacityEnabled) {
        toolStore.setBrushOpacity(session.startOpacity - deltaY * BRUSH_ADJUST_OPACITY_SENSITIVITY);
      }
      suppressContextMenuRef.current = true;
    },
    []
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
        startSize: 0,
        startOpacity: 1,
      };
      sessionRef.current = session;
      if (lassoMode === 'polygonal') {
        startTemporaryLasso(session, event);
      }
      return true;
    },
    [canOrbitSkysphere, eventToCanvasPoint, resolveTemporaryLassoMode, startTemporaryLasso]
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
          startBrushParameterAdjust(session) || startTemporaryLasso(session, event);
        }
      }
      if (session.dragAction === 'skysphereOrbit') {
        rotateSkysphereCameraByClientDelta(
          event.clientX - session.latestClientX,
          event.clientY - session.latestClientY
        );
        suppressContextMenuRef.current = true;
      } else if (session.dragAction === 'brushParameterAdjust') {
        updateBrushParameterAdjust(session, event);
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
    [
      canOrbitSkysphere,
      eventToCanvasPoint,
      moveTemporaryLasso,
      startBrushParameterAdjust,
      startTemporaryLasso,
      updateBrushParameterAdjust,
    ]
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
