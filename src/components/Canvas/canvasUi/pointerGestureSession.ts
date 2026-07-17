/**
 * Canvas Click Drag adapters for the unified pointer shortcut gesture
 * session (src/shortcuts/pointerGestureSession.ts).
 *
 * The adapters only translate the session lifecycle into the surface's
 * existing brush / skysphere math — thresholding and Click-vs-Drag
 * disambiguation live in the shared session, and the deltas below are the
 * exact ones the pre-migration right-button drag used:
 * - brush adjust: size/opacity from the FULL delta since pointerdown;
 * - skysphere orbit: camera rotation from PER-MOVE increments.
 */
import type { PointerClickDragAdapter } from '@/shortcuts/pointerGestureSession';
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

export function createBrushParameterAdjustAdapter(): PointerClickDragAdapter<PointerEvent> {
  let downClientX = 0;
  let downClientY = 0;
  let startSize = 1;
  let startOpacity = 1;

  const apply = (event: PointerEvent): void => {
    const deltaX = event.clientX - downClientX;
    const deltaY = event.clientY - downClientY;
    const toolStore = useToolStore.getState();
    toolStore.setCurrentSize(calculateBrushSizeFromRightDragDelta(startSize, deltaX));
    toolStore.setBrushOpacity(startOpacity - deltaY * BRUSH_ADJUST_OPACITY_SENSITIVITY);
  };

  return {
    begin(downEvent, activationEvent) {
      const toolState = useToolStore.getState();
      if (toolState.currentTool !== 'brush' && toolState.currentTool !== 'eraser') return false;
      downClientX = downEvent.clientX;
      downClientY = downEvent.clientY;
      startSize = toolState.getCurrentSize();
      startOpacity = toolState.brushOpacity;
      // Mirrors the legacy behavior: the threshold-crossing move already
      // applies its full down-delta, so the adjustment starts immediately.
      apply(activationEvent);
      return true;
    },
    move(event) {
      apply(event);
    },
    end() {
      // Stateless teardown: values already committed to the tool store.
    },
    cancel() {
      // No rollback: legacy right-drag also kept the adjusted values.
    },
  };
}

export function createSkysphereOrbitAdapter(): PointerClickDragAdapter<PointerEvent> {
  let latestClientX = 0;
  let latestClientY = 0;

  const orbit = (event: PointerEvent): void => {
    rotateSkysphereCameraByClientDelta(
      event.clientX - latestClientX,
      event.clientY - latestClientY
    );
    latestClientX = event.clientX;
    latestClientY = event.clientY;
  };

  return {
    begin(downEvent, activationEvent) {
      latestClientX = downEvent.clientX;
      latestClientY = downEvent.clientY;
      orbit(activationEvent);
      return true;
    },
    move(event) {
      orbit(event);
    },
    end() {
      // Camera state persists after the gesture, matching legacy behavior.
    },
    cancel() {
      // Camera state persists after the gesture, matching legacy behavior.
    },
  };
}
