import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('keeps right-click under the drag threshold as the context menu gesture', () => {
    const openedAt: Array<{ x: number; y: number }> = [];
    const beginTemporaryLasso = vi.fn(() => true);

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: (x, y) => openedAt.push({ x, y }),
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(20, 30));
      result.current.end(makePointerEvent(22, 32));
    });

    expect(beginTemporaryLasso).not.toHaveBeenCalled();
    expect(openedAt).toEqual([{ x: 22, y: 32 }]);
  });

  it('starts temporary freehand lasso from brush right-drag after the threshold', () => {
    const beginTemporaryLasso = vi.fn(() => true);
    const moveTemporaryLasso = vi.fn();
    const endTemporaryLasso = vi.fn();

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
        moveTemporaryLasso,
        endTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 10));
      expect(result.current.move(makePointerEvent(25, 10))).toBe(true);
      result.current.end(makePointerEvent(30, 20));
    });

    expect(beginTemporaryLasso).toHaveBeenCalledWith(
      { x: 10, y: 10 },
      'freehand',
      expect.anything()
    );
    expect(moveTemporaryLasso).toHaveBeenCalledWith({ x: 25, y: 10 }, expect.anything());
    expect(endTemporaryLasso).toHaveBeenCalledWith({ x: 30, y: 20 }, expect.anything());
  });

  it('starts Alt right-button polygonal lasso immediately', () => {
    const beginTemporaryLasso = vi.fn(() => true);

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'polygonal',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(40, 50));
    });

    expect(beginTemporaryLasso).toHaveBeenCalledWith(
      { x: 40, y: 50 },
      'polygonal',
      expect.anything()
    );
  });

  it('keeps skysphere right-drag orbit ahead of temporary lasso', () => {
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
      skysphereViewMode: 'sphere',
    });
    const beginTemporaryLasso = vi.fn(() => true);

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: true,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(0, 0));
      result.current.move(makePointerEvent(20, 0));
    });

    expect(beginTemporaryLasso).not.toHaveBeenCalled();
    expect(useViewportStore.getState().skysphereCamera.yaw).toBeGreaterThan(0);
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
