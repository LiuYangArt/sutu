import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';

import {
  calculateBrushSizeFromRightDragDelta,
  rotateSkysphereCameraByClientDelta,
  useRightPointerGestureSession,
} from '../canvasUi/pointerGestureSession';

const initialToolState = useToolStore.getState();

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
        rightClickDragAdjustBrushSizeEnabled: false,
        rightClickDragAdjustBrushOpacityEnabled: false,
      },
    }));
    useToolStore.setState({
      ...initialToolState,
      currentTool: 'brush',
      brushSize: 20,
      eraserSize: 20,
      brushOpacity: 0.5,
    });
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

  it('adjusts brush size from horizontal right-drag before temporary lasso', () => {
    const beginTemporaryLasso = vi.fn(() => true);
    const setCurrentSize = vi.fn();
    const setBrushOpacity = vi.fn();
    useToolStore.setState({
      currentTool: 'brush',
      brushSize: 20,
      brushOpacity: 0.5,
      getCurrentSize: () => 20,
      setCurrentSize,
      setBrushOpacity,
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragAdjustBrushSizeEnabled: true,
        rightClickDragAdjustBrushOpacityEnabled: false,
      },
    }));

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 10));
      expect(result.current.move(makePointerEvent(30, 10))).toBe(true);
    });

    const expectedSize = calculateBrushSizeFromRightDragDelta(20, 20);
    expect(setCurrentSize).toHaveBeenCalledWith(expectedSize);
    expect(setBrushOpacity).not.toHaveBeenCalled();
    expect(beginTemporaryLasso).not.toHaveBeenCalled();
  });

  it('adjusts brush opacity from upward right-drag before temporary lasso', () => {
    const beginTemporaryLasso = vi.fn(() => true);
    const setCurrentSize = vi.fn();
    const setBrushOpacity = vi.fn();
    useToolStore.setState({
      currentTool: 'brush',
      brushOpacity: 0.5,
      getCurrentSize: () => 20,
      setCurrentSize,
      setBrushOpacity,
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragAdjustBrushSizeEnabled: false,
        rightClickDragAdjustBrushOpacityEnabled: true,
      },
    }));

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 30));
      expect(result.current.move(makePointerEvent(10, 10))).toBe(true);
    });

    expect(setBrushOpacity).toHaveBeenCalledWith(0.6);
    expect(setCurrentSize).not.toHaveBeenCalled();
    expect(beginTemporaryLasso).not.toHaveBeenCalled();
  });

  it('falls back to temporary lasso when both brush adjust toggles are disabled', () => {
    const beginTemporaryLasso = vi.fn(() => true);
    useToolStore.setState({
      currentTool: 'brush',
      setCurrentSize: vi.fn(),
      setBrushOpacity: vi.fn(),
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragAdjustBrushSizeEnabled: false,
        rightClickDragAdjustBrushOpacityEnabled: false,
      },
    }));

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 10));
      expect(result.current.move(makePointerEvent(30, 10))).toBe(true);
    });

    expect(beginTemporaryLasso).toHaveBeenCalledWith(
      { x: 10, y: 10 },
      'freehand',
      expect.anything()
    );
  });

  it('keeps skysphere orbit ahead of brush parameter adjustment', () => {
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
      skysphereViewMode: 'sphere',
    });
    const beginTemporaryLasso = vi.fn(() => true);
    const setCurrentSize = vi.fn();
    useToolStore.setState({
      currentTool: 'brush',
      getCurrentSize: () => 20,
      setCurrentSize,
      setBrushOpacity: vi.fn(),
    });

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

    expect(useViewportStore.getState().skysphereCamera.yaw).toBeGreaterThan(0);
    expect(setCurrentSize).not.toHaveBeenCalled();
    expect(beginTemporaryLasso).not.toHaveBeenCalled();
  });

  it('adjusts eraser size through the current size path', () => {
    const beginTemporaryLasso = vi.fn(() => true);
    const setCurrentSize = vi.fn();
    useToolStore.setState({
      currentTool: 'eraser',
      eraserSize: 40,
      brushOpacity: 0.5,
      getCurrentSize: () => 40,
      setCurrentSize,
      setBrushOpacity: vi.fn(),
    });
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        rightClickDragAdjustBrushSizeEnabled: true,
        rightClickDragAdjustBrushOpacityEnabled: false,
      },
    }));

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
        resolveTemporaryLassoMode: () => 'freehand',
        eventToCanvasPoint: (event) => ({ x: event.clientX, y: event.clientY }),
        beginTemporaryLasso,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 10));
      expect(result.current.move(makePointerEvent(30, 10))).toBe(true);
    });

    const expectedSize = calculateBrushSizeFromRightDragDelta(40, 20);
    expect(setCurrentSize).toHaveBeenCalledWith(expectedSize);
    expect(beginTemporaryLasso).not.toHaveBeenCalled();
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
