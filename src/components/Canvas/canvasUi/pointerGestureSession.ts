/**
 * Click-type pointer gesture session (right-button click vs drag).
 *
 * EXCEPTION to the unified pointer dispatcher: `color.openQuickPicker` and
 * `canvas.contextMenu` stay on this legacy path instead of going through
 * `dispatchShortcutPointerEvent`, because their click/drag disambiguation
 * depends on the pointerup threshold (click opens a panel, drag adjusts the
 * brush or orbits the skysphere). Resolving at pointerdown would fire the
 * panel on press, which is a behavior regression. See
 * docs/standards/unified-shortcuts.md (click-type pointer exceptions) for the
 * exception entry and migration condition.
 */
import type React from 'react';
import { useCallback, useRef } from 'react';
import { executeCommandById } from '@/commands/runtime';
import { pointerEventToBinding } from '@/shortcuts/binding';
import { useShortcutStore } from '@/shortcuts/store';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import {
  BRUSH_SIZE_SLIDER_CONFIG,
  countToSliderProgress,
  sliderProgressToValue,
} from '@/utils/sliderScales';
import { clampSkyspherePitch } from './skysphereProjection';

const SKYSPHERE_ORBIT_SENSITIVITY = 0.006;
const BRUSH_ADJUST_SIZE_PROGRESS_SENSITIVITY = 1 / 400;
const BRUSH_ADJUST_OPACITY_SENSITIVITY = 0.005;
const BRUSH_ADJUST_SIZE_MIN = 1;
const BRUSH_ADJUST_SIZE_MAX = 1000;
const RIGHT_POINTER_DRAG_THRESHOLD_PX = 10;

type RightPointerGestureOutcome = 'none' | 'click' | 'drag';
type RightPointerDragAction = 'skysphereOrbit' | 'brushParameterAdjust';

interface RightPointerGestureSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  latestClientX: number;
  latestClientY: number;
  movedBeyondClickTolerance: boolean;
  dragging: boolean;
  dragAction: RightPointerDragAction | null;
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

export function isPointerGestureShortcutBinding(
  commandId: string,
  event: PointerEvent | React.PointerEvent<HTMLDivElement>
): boolean {
  const nativeEvent = 'nativeEvent' in event ? event.nativeEvent : event;
  const binding = pointerEventToBinding(nativeEvent);
  if (!binding) return false;
  const commandIds = useShortcutStore.getState().commandIdsByBinding[binding] ?? [];
  return commandIds.includes(commandId);
}

export function dispatchPointerGestureShortcut(
  commandId: string,
  event: PointerEvent | React.PointerEvent<HTMLDivElement>
): boolean {
  const nativeEvent = 'nativeEvent' in event ? event.nativeEvent : event;
  if (!isPointerGestureShortcutBinding(commandId, event)) return false;
  return executeCommandById(commandId, 'pointerGesture', nativeEvent);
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

export function useRightPointerGestureSession(params: {
  canOrbitSkysphere: boolean;
  openContextMenu: (x: number, y: number) => void;
}) {
  const { canOrbitSkysphere, openContextMenu } = params;
  const sessionRef = useRef<RightPointerGestureSession | null>(null);
  const suppressContextMenuRef = useRef(false);

  const startBrushParameterAdjust = useCallback((session: RightPointerGestureSession): boolean => {
    const toolState = useToolStore.getState();
    if (toolState.currentTool !== 'brush' && toolState.currentTool !== 'eraser') return false;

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
      toolStore.setCurrentSize(calculateBrushSizeFromRightDragDelta(session.startSize, deltaX));
      toolStore.setBrushOpacity(session.startOpacity - deltaY * BRUSH_ADJUST_OPACITY_SENSITIVITY);
      suppressContextMenuRef.current = true;
    },
    []
  );

  const begin = useCallback((event: React.PointerEvent<HTMLDivElement>): boolean => {
    if (event.button !== 2) return false;
    const session: RightPointerGestureSession = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      latestClientX: event.clientX,
      latestClientY: event.clientY,
      movedBeyondClickTolerance: false,
      dragging: false,
      dragAction: null,
      startSize: 0,
      startOpacity: 1,
    };
    sessionRef.current = session;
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
      if (!session.movedBeyondClickTolerance && distance > RIGHT_POINTER_DRAG_THRESHOLD_PX) {
        session.movedBeyondClickTolerance = true;
        if (canOrbitSkysphere && dispatchPointerGestureCommand('view.skysphereOrbit')) {
          session.dragging = true;
          session.dragAction = 'skysphereOrbit';
        } else if (!session.dragging) {
          startBrushParameterAdjust(session);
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
      }
      session.latestClientX = event.clientX;
      session.latestClientY = event.clientY;
      return session.dragging;
    },
    [canOrbitSkysphere, startBrushParameterAdjust, updateBrushParameterAdjust]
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
        if (dispatchPointerGestureShortcut('color.openQuickPicker', event)) {
          return 'click';
        }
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
