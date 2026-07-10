import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useShortcutStore } from '@/shortcuts/store';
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

describe('right pointer gestures', () => {
  beforeEach(() => {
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
    expect(getCommandDefinitionById('color.openQuickPicker')).not.toBeNull();
    expect(getCommandDefinitionById('view.skysphereOrbit')).not.toBeNull();
  });

  it('runs Shift+right-click color quick picker before the canvas context menu', () => {
    const openedAt: Array<{ x: number; y: number }> = [];
    const contextMenuOpened = vi.fn();
    const previousBridge = window.__canvasOpenColorQuickPanel;
    window.__canvasOpenColorQuickPanel = (x: number, y: number) => openedAt.push({ x, y });
    useShortcutStore.setState((state) => ({
      ...state,
      commandIdsByBinding: {
        ...state.commandIdsByBinding,
        'Shift+MouseRight': ['color.openQuickPicker'],
      },
    }));

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: contextMenuOpened,
      })
    );

    act(() => {
      result.current.begin({ ...makePointerEvent(20, 30), shiftKey: true });
      result.current.end({ ...makePointerEvent(22, 32), shiftKey: true });
    });

    expect(openedAt).toEqual([{ x: 22, y: 32 }]);
    expect(contextMenuOpened).not.toHaveBeenCalled();
    if (previousBridge) {
      window.__canvasOpenColorQuickPanel = previousBridge;
    } else {
      delete window.__canvasOpenColorQuickPanel;
    }
  });

  it('keeps right-click under the drag threshold as the context menu gesture', () => {
    const openedAt: Array<{ x: number; y: number }> = [];

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: (x, y) => openedAt.push({ x, y }),
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(20, 30));
      result.current.end(makePointerEvent(22, 32));
    });

    expect(openedAt).toEqual([{ x: 22, y: 32 }]);
  });

  it('adjusts brush size and opacity from right-drag', () => {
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

    const { result } = renderHook(() =>
      useRightPointerGestureSession({
        canOrbitSkysphere: false,
        openContextMenu: () => undefined,
      })
    );

    act(() => {
      result.current.begin(makePointerEvent(10, 10));
      expect(result.current.move(makePointerEvent(30, 0))).toBe(true);
    });

    expect(setCurrentSize).toHaveBeenCalledWith(calculateBrushSizeFromRightDragDelta(20, 20));
    expect(setBrushOpacity).toHaveBeenCalledWith(0.55);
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

  it('uses the fixed drag threshold before orbiting', () => {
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
      expect(result.current.move(makePointerEvent(10, 0))).toBe(false);
      expect(result.current.move(makePointerEvent(11, 0))).toBe(true);
    });

    expect(useViewportStore.getState().skysphereCamera.yaw).toBeGreaterThan(0);
  });
});
