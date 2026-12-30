import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';

import {
  calculateBrushSizeFromRightDragDelta,
  createBrushParameterAdjustAdapter,
  createSkysphereOrbitAdapter,
  rotateSkysphereCameraByClientDelta,
} from '../canvasUi/pointerGestureSession';

const initialToolState = useToolStore.getState();
const initialDocumentKind = useViewportStore.getState().skysphereViewMode;

function makePointerEvent(clientX: number, clientY: number, pointerId = 1): PointerEvent {
  return {
    button: 2,
    pointerId,
    clientX,
    clientY,
  } as PointerEvent;
}

describe('canvas pointer gesture commands', () => {
  it('registers pointer gesture commands through the unified command registry', () => {
    expect(getCommandDefinitionById('canvas.contextMenu')).not.toBeNull();
    expect(getCommandDefinitionById('color.openQuickPicker')).not.toBeNull();
    expect(getCommandDefinitionById('view.skysphereOrbit')).not.toBeNull();
    expect(getCommandDefinitionById('brush.adjustParameters')).not.toBeNull();
  });

  it('marks the legacy dev-only commands user-visible with pointer defaults', () => {
    const contextMenu = getCommandDefinitionById('canvas.contextMenu');
    const orbit = getCommandDefinitionById('view.skysphereOrbit');
    const brushAdjust = getCommandDefinitionById('brush.adjustParameters');

    expect(contextMenu?.visibility).toBe('user');
    expect(orbit?.visibility).toBe('user');
    expect(brushAdjust?.visibility).toBe('user');
    expect(contextMenu?.defaultBindings.windows).toEqual([
      { pointer: 'MouseRight', gesture: 'click' },
    ]);
    expect(orbit?.defaultBindings.windows).toEqual([
      { pointer: 'MouseRight', gesture: 'clickDrag' },
    ]);
    expect(brushAdjust?.defaultBindings.windows).toEqual([
      { pointer: 'MouseRight', gesture: 'clickDrag' },
    ]);
    expect(orbit?.contexts).toEqual(['skysphere']);
    expect(brushAdjust?.contexts).toEqual(['canvas2d']);
  });
});

describe('brush parameter adjust adapter', () => {
  beforeEach(() => {
    useToolStore.setState({
      ...initialToolState,
      currentTool: 'brush',
      brushSize: 20,
      eraserSize: 20,
      brushOpacity: 0.5,
    });
  });

  it('applies the full down-delta immediately when the drag activates', () => {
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
    const adapter = createBrushParameterAdjustAdapter();

    const began = adapter.begin(makePointerEvent(10, 10), makePointerEvent(30, 0));

    expect(began).toBe(true);
    expect(setCurrentSize).toHaveBeenCalledWith(calculateBrushSizeFromRightDragDelta(20, 20));
    expect(setBrushOpacity).not.toHaveBeenCalled();
  });

  it('keeps computing size from the original pointerdown without changing opacity', () => {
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
    const adapter = createBrushParameterAdjustAdapter();
    adapter.begin(makePointerEvent(10, 10), makePointerEvent(45, 10));

    adapter.move(makePointerEvent(110, 60));

    expect(setCurrentSize).toHaveBeenLastCalledWith(calculateBrushSizeFromRightDragDelta(20, 100));
    expect(setBrushOpacity).not.toHaveBeenCalled();
  });

  it('declines to begin when the tool is not brush or eraser', () => {
    useToolStore.setState({ ...initialToolState, currentTool: 'move' });
    const adapter = createBrushParameterAdjustAdapter();

    expect(adapter.begin(makePointerEvent(10, 10), makePointerEvent(50, 10))).toBe(false);
  });

  it('scales right-drag brush adjustment smoothly up to 5000px and back to 1px', () => {
    expect(calculateBrushSizeFromRightDragDelta(1, 200)).toBe(100);
    expect(calculateBrushSizeFromRightDragDelta(1, 300)).toBe(966);
    expect(calculateBrushSizeFromRightDragDelta(1, 400)).toBe(5000);
    expect(calculateBrushSizeFromRightDragDelta(1, 600)).toBe(5000);
    expect(calculateBrushSizeFromRightDragDelta(5000, -400)).toBe(1);
  });
});

describe('skysphere orbit adapter', () => {
  beforeEach(() => {
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0, fovDegrees: 55 },
      skysphereViewMode: 'sphere',
    });
  });

  it('rotates the shared skysphere camera from client deltas', () => {
    rotateSkysphereCameraByClientDelta(10, -5);

    const camera = useViewportStore.getState().skysphereCamera;
    expect(camera.yaw).toBeCloseTo(0.06, 6);
    expect(camera.pitch).toBeCloseTo(-0.03, 6);
    expect(camera.fovDegrees).toBe(55);
  });

  it('orbits with per-move increments starting from the pointerdown point', () => {
    const adapter = createSkysphereOrbitAdapter();

    adapter.begin(makePointerEvent(0, 0), makePointerEvent(31, 0));
    const afterBegin = useViewportStore.getState().skysphereCamera.yaw;
    expect(afterBegin).toBeCloseTo(31 * 0.006, 6);

    adapter.move(makePointerEvent(41, 0));
    expect(useViewportStore.getState().skysphereCamera.yaw).toBeCloseTo(41 * 0.006, 6);

    adapter.move(makePointerEvent(31, 0));
    expect(useViewportStore.getState().skysphereCamera.yaw).toBeCloseTo(31 * 0.006, 6);
  });

  it('restores view mode after the suite', () => {
    expect(initialDocumentKind).toBeDefined();
    useViewportStore.setState({ skysphereViewMode: 'plane' });
  });
});
