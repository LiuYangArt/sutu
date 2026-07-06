import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useSettingsStore } from '@/stores/settings';
import { useViewportStore } from '@/stores/viewport';
import {
  rotateSkysphereCameraByClientDelta,
  useRightPointerGestureSession,
} from '../canvasUi/pointerGestureSession';

function makePointerEvent(
  clientX: number,
  clientY: number,
  pointerId = 1
): React.PointerEvent<HTMLDivElement> {
  return {
    button: 2,
    pointerId,
    clientX,
    clientY,
  } as React.PointerEvent<HTMLDivElement>;
}

describe('skysphere pointer gestures', () => {
  beforeEach(() => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragThresholdPx: 10,
      },
    }));
  });

  it('registers pointer gesture commands through the unified command registry', () => {
    expect(getCommandDefinitionById('canvas.contextMenu')).not.toBeNull();
    expect(getCommandDefinitionById('view.skysphereOrbit')).not.toBeNull();
  });

  it('rotates the shared skysphere camera from right-drag deltas', () => {
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
      skysphereViewMode: 'sphere',
    });

    rotateSkysphereCameraByClientDelta(10, -5);

    const camera = useViewportStore.getState().skysphereCamera;
    expect(camera.yaw).toBeCloseTo(0.06, 6);
    expect(camera.pitch).toBeCloseTo(-0.03, 6);
    expect(camera.fovDegrees).toBe(55);
  });

  it('uses the configured right-click drag threshold before orbiting', () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragThresholdPx: 12,
      },
    }));
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
      skysphereViewMode: 'sphere',
    });

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: true,
        openContextMenu: () => undefined,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(0, 0));
      expect(result.current.move(makePointerEvent(11, 0))).toBe(false);
      expect(result.current.move(makePointerEvent(13, 0))).toBe(true);
    });

    expect(useViewportStore.getState().skysphereCamera.yaw).toBeGreaterThan(0);
  });
});
