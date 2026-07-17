import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useShortcutStore } from '@/shortcuts/store';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import { useCanvasUiInteractions } from '../canvasUi/useCanvasUiInteractions';
import { calculateBrushSizeFromRightDragDelta } from '../canvasUi/pointerGestureSession';

const initialShortcutState = useShortcutStore.getState();
const initialToolState = useToolStore.getState();

interface PointerInit {
  type?: string;
  button?: number;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  shiftKey?: boolean;
}

function makePointerEvent(init: PointerInit): React.PointerEvent<HTMLDivElement> {
  const type = init.type ?? 'pointerdown';
  const nativeEvent = {
    type,
    isPrimary: true,
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    shiftKey: init.shiftKey ?? false,
    target: null,
  } as PointerEvent;
  return {
    type,
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    nativeEvent,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    currentTarget: {} as HTMLDivElement,
  } as unknown as React.PointerEvent<HTMLDivElement>;
}

function renderInteractions() {
  const handlePointerDown = vi.fn();
  const handlePointerMove = vi.fn();
  const handlePointerUp = vi.fn();
  const handlePointerCancel = vi.fn();
  const touchHandler = vi.fn(() => false);
  const view = renderHook(() =>
    useCanvasUiInteractions({
      freeTransform: {
        isActive: false,
        rotateByDegrees: vi.fn(),
        flipHorizontal: vi.fn(),
        flipVertical: vi.fn(),
        handleDoubleClick: vi.fn(),
      },
      isBrushQuickPanelTool: true,
      isSelectionContextMenuTool: false,
      handlePointerDown,
      handlePointerMove,
      handlePointerUp,
      handlePointerCancel,
      handleTouchGesturePointerDown: touchHandler,
      handleTouchGesturePointerMove: touchHandler,
      handleTouchGesturePointerUp: touchHandler,
      handleTouchGesturePointerCancel: touchHandler,
      handleTouchGestureLostPointerCapture: touchHandler,
    })
  );
  return { ...view, handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel };
}

function restoreStores(): void {
  useShortcutStore.setState({
    bindings: initialShortcutState.defaultBindings,
    bindingLabels: initialShortcutState.bindingLabels,
    commandIdsByBinding: initialShortcutState.commandIdsByBinding,
    clickDragThresholdPx: 30,
    paletteOpen: false,
    recording: false,
  });
  useToolStore.setState({
    ...initialToolState,
    currentTool: 'brush',
    brushSize: 20,
    eraserSize: 20,
    brushOpacity: 0.5,
  });
  useViewportStore.setState({ skysphereViewMode: 'plane' });
}

describe('canvas pointer shortcut wiring', () => {
  beforeEach(() => {
    restoreStores();
  });

  afterEach(() => {
    restoreStores();
    vi.restoreAllMocks();
  });

  it('lets an unbound left button fall through to the stroke ingress', () => {
    const { result, handlePointerDown } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 0, clientX: 5, clientY: 5 })
      );
    });

    expect(handlePointerDown).toHaveBeenCalledTimes(1);
  });

  it('opens the current tool panel on a right click within the threshold', () => {
    const { result, handlePointerDown, handlePointerMove, handlePointerUp } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 2, clientX: 20, clientY: 30 })
      );
      result.current.handleCanvasPointerMove(
        makePointerEvent({ type: 'pointermove', button: 2, clientX: 24, clientY: 33 })
      );
      result.current.handleCanvasPointerUp(
        makePointerEvent({ type: 'pointerup', button: 2, clientX: 24, clientY: 33 })
      );
    });

    expect(handlePointerDown).not.toHaveBeenCalled();
    expect(handlePointerMove).not.toHaveBeenCalled();
    expect(handlePointerUp).not.toHaveBeenCalled();
    expect(result.current.brushQuickPanelOpen).toBe(true);
    expect(result.current.brushQuickPanelAnchor).toEqual({ x: 24, y: 33 });
  });

  it('adjusts brush parameters on a right drag beyond the threshold and suppresses the click', () => {
    const { result, handlePointerDown, handlePointerMove } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 2, clientX: 20, clientY: 30 })
      );
      result.current.handleCanvasPointerMove(
        makePointerEvent({ type: 'pointermove', button: 2, clientX: 51, clientY: 30 })
      );
      result.current.handleCanvasPointerMove(
        makePointerEvent({ type: 'pointermove', button: 2, clientX: 70, clientY: 30 })
      );
      result.current.handleCanvasPointerUp(
        makePointerEvent({ type: 'pointerup', button: 2, clientX: 70, clientY: 30 })
      );
    });

    expect(handlePointerDown).not.toHaveBeenCalled();
    expect(handlePointerMove).not.toHaveBeenCalled();
    const toolState = useToolStore.getState();
    expect(toolState.getCurrentSize()).toBeCloseTo(calculateBrushSizeFromRightDragDelta(20, 50), 6);
    expect(toolState.brushOpacity).toBeCloseTo(0.5, 6);
    expect(result.current.brushQuickPanelOpen).toBe(false);
  });

  it('keeps brush values untouched when a right drag stays inside the threshold', () => {
    const { result } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 2, clientX: 20, clientY: 30 })
      );
      result.current.handleCanvasPointerMove(
        makePointerEvent({ type: 'pointermove', button: 2, clientX: 49, clientY: 30 })
      );
      result.current.handleCanvasPointerUp(
        makePointerEvent({ type: 'pointerup', button: 2, clientX: 49, clientY: 30 })
      );
    });

    expect(useToolStore.getState().getCurrentSize()).toBe(20);
    expect(useToolStore.getState().brushOpacity).toBeCloseTo(0.5, 6);
    // ...and the Click still fires at the release position.
    expect(result.current.brushQuickPanelOpen).toBe(true);
  });

  it('opens the color quick picker for a bound Shift+right click', () => {
    useShortcutStore
      .getState()
      .setCommandBindings('color.openQuickPicker', [
        { kind: 'pointer', chord: 'Shift+MouseRight', gesture: 'click' },
      ]);
    const { result } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 2, shiftKey: true, clientX: 10, clientY: 10 })
      );
      result.current.handleCanvasPointerUp(
        makePointerEvent({ type: 'pointerup', button: 2, shiftKey: true, clientX: 11, clientY: 12 })
      );
    });

    expect(result.current.colorQuickPanelOpen).toBe(true);
    expect(result.current.colorQuickPanelAnchor).toEqual({ x: 11, y: 12 });
    expect(result.current.brushQuickPanelOpen).toBe(false);
  });

  it('lets the right button fall through when its bindings are cleared', () => {
    useShortcutStore.getState().setCommandBindings('canvas.contextMenu', []);
    useShortcutStore.getState().setCommandBindings('brush.adjustParameters', []);
    const { result, handlePointerDown } = renderInteractions();

    act(() => {
      result.current.handleCanvasPointerDown(
        makePointerEvent({ button: 2, clientX: 20, clientY: 30 })
      );
    });

    expect(handlePointerDown).toHaveBeenCalledTimes(1);
  });
});
