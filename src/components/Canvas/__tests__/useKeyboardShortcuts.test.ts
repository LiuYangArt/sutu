import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { attachShortcutRuntime } from '@/commands/runtime';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useShortcutStore } from '@/shortcuts/store';
import type { ToolType } from '@/stores/tool';
import type { SelectionSnapshot } from '@/stores/selection';

function dispatchWindowKeyDown(init: KeyboardEventInit & { code: string }): void {
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    })
  );
}

function dispatchWindowKeyUp(init: KeyboardEventInit & { code: string }): void {
  window.dispatchEvent(
    new KeyboardEvent('keyup', {
      bubbles: true,
      cancelable: true,
      ...init,
    })
  );
}

function dispatchInputKeyDown(
  target: HTMLInputElement | HTMLTextAreaElement,
  init: KeyboardEventInit & { code: string }
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe('useKeyboardShortcuts', () => {
  beforeEach(() => {
    // Ensure selection store starts in a stable state
    useSelectionStore.setState({ isMoving: false });
    useSelectionStore.getState().setSelectionShape('rect');
    clearFloatingSelectionSession();
  });

  afterEach(() => {
    useShortcutStore.setState({ initialized: false });
    clearFloatingSelectionSession();
    vi.restoreAllMocks();
  });

  it('handles Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', () => {
    const handleUndo = vi.fn();
    const handleRedo = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo,
        handleRedo,
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyZ', ctrlKey: true });
      dispatchWindowKeyDown({ code: 'KeyZ', ctrlKey: true, shiftKey: true });
      dispatchWindowKeyDown({ code: 'KeyY', ctrlKey: true });
    });

    expect(handleUndo).toHaveBeenCalledTimes(1);
    expect(handleRedo).toHaveBeenCalledTimes(2);
  });

  it('ignores repeated Ctrl+Z keydown to avoid accidental multi-undo', () => {
    const handleUndo = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo,
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyZ', ctrlKey: true, repeat: false });
      dispatchWindowKeyDown({ code: 'KeyZ', ctrlKey: true, repeat: true });
    });

    expect(handleUndo).toHaveBeenCalledTimes(1);
  });

  it('handles Ctrl+J: duplicate active layer', () => {
    const handleDuplicateActiveLayer = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleDuplicateActiveLayer,
      })
    );

    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyJ',
      ctrlKey: true,
    });

    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(handleDuplicateActiveLayer).toHaveBeenCalledTimes(1);
  });

  it('handles Ctrl+E / Ctrl+Alt+E for merge shortcuts', () => {
    const handleMergeSelectedLayers = vi.fn();
    const handleMergeAllLayers = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleMergeSelectedLayers,
        handleMergeAllLayers,
      })
    );

    const ctrlE = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyE',
      ctrlKey: true,
    });
    const ctrlAltE = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyE',
      ctrlKey: true,
      altKey: true,
    });

    act(() => {
      window.dispatchEvent(ctrlE);
      window.dispatchEvent(ctrlAltE);
    });

    expect(ctrlE.defaultPrevented).toBe(true);
    expect(ctrlAltE.defaultPrevented).toBe(true);
    expect(handleMergeSelectedLayers).toHaveBeenCalledTimes(1);
    expect(handleMergeAllLayers).toHaveBeenCalledTimes(1);
  });

  it('does not consume Ctrl+Shift+E so app-level quick export can handle it', () => {
    const handleMergeSelectedLayers = vi.fn();
    const handleMergeAllLayers = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleMergeSelectedLayers,
        handleMergeAllLayers,
      })
    );

    const ctrlShiftE = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyE',
      ctrlKey: true,
      shiftKey: true,
    });

    act(() => {
      window.dispatchEvent(ctrlShiftE);
    });

    expect(ctrlShiftE.defaultPrevented).toBe(false);
    expect(handleMergeSelectedLayers).not.toHaveBeenCalled();
    expect(handleMergeAllLayers).not.toHaveBeenCalled();
  });

  it('handles N: create layer', () => {
    const handleCreateLayer = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleCreateLayer,
      })
    );

    const keyN = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyN',
    });

    act(() => {
      window.dispatchEvent(keyN);
    });

    expect(keyN.defaultPrevented).toBe(true);
    expect(handleCreateLayer).toHaveBeenCalledTimes(1);
  });

  it('handles Ctrl/Meta + C and lets Ctrl/Meta + V flow to native paste event', () => {
    const handleCopyImage = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleCopyImage,
      })
    );

    const ctrlC = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyC',
      ctrlKey: true,
    });
    const ctrlV = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyV',
      ctrlKey: true,
    });
    const metaC = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyC',
      metaKey: true,
    });
    const metaV = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyV',
      metaKey: true,
    });

    act(() => {
      window.dispatchEvent(ctrlC);
      window.dispatchEvent(ctrlV);
      window.dispatchEvent(metaC);
      window.dispatchEvent(metaV);
    });

    expect(ctrlC.defaultPrevented).toBe(true);
    expect(ctrlV.defaultPrevented).toBe(false);
    expect(metaC.defaultPrevented).toBe(true);
    expect(metaV.defaultPrevented).toBe(false);
    expect(handleCopyImage).toHaveBeenCalledTimes(2);
  });

  it('handles tool switching keys and ignores repeats (except brackets)', () => {
    const setTool = vi.fn<[ToolType], void>();
    const setCurrentSize = vi.fn<[number], void>();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool,
        setCurrentSize,
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyB' });
      dispatchWindowKeyDown({ code: 'KeyE' });
      dispatchWindowKeyDown({ code: 'KeyM' });
      dispatchWindowKeyDown({ code: 'KeyG' });
      dispatchWindowKeyDown({ code: 'KeyS' });
      dispatchWindowKeyDown({ code: 'KeyV' });
      dispatchWindowKeyDown({ code: 'KeyZ' });
      dispatchWindowKeyDown({ code: 'KeyV', ctrlKey: true });
    });

    expect(setTool).toHaveBeenCalledWith('brush');
    expect(setTool).toHaveBeenCalledWith('eraser');
    expect(setTool).toHaveBeenCalledWith('select');
    expect(setTool).toHaveBeenCalledWith('gradient');
    expect(setTool).toHaveBeenCalledWith('lasso');
    expect(setTool).toHaveBeenCalledWith('move');
    expect(setTool).toHaveBeenCalledWith('zoom');
    expect(setTool).toHaveBeenCalledTimes(7);

    setTool.mockClear();
    setCurrentSize.mockClear();

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyB', repeat: true });
      dispatchWindowKeyDown({ code: 'BracketLeft', repeat: true });
      dispatchWindowKeyDown({ code: 'BracketRight', repeat: true });
    });

    expect(setTool).not.toHaveBeenCalled();
    // Bracket keys should trigger setCurrentSize with non-linear stepped values
    // From 50px: BracketLeft decreases, BracketRight increases
    // We don't assert exact values since they depend on non-linear mapping,
    // but verify the calls were made
    expect(setCurrentSize).toHaveBeenCalledTimes(2);
    const calls = setCurrentSize.mock.calls;
    expect(calls[0]?.[0]).toBeLessThan(50); // BracketLeft decreased
    expect(calls[1]?.[0]).toBeGreaterThan(50); // BracketRight increased
  });

  it('handles Ctrl+M to open curves panel and keeps M for select tool', () => {
    const setTool = vi.fn<[ToolType], void>();
    const handleOpenCurvesPanel = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool,
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleOpenCurvesPanel,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyM', ctrlKey: true });
      dispatchWindowKeyDown({ code: 'KeyM' });
    });

    expect(handleOpenCurvesPanel).toHaveBeenCalledTimes(1);
    expect(setTool).toHaveBeenCalledWith('select');
  });

  it('handles Shift+M: toggles marquee shape and switches to select tool', () => {
    const setTool = vi.fn<[ToolType], void>();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool,
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    const first = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyM',
      shiftKey: true,
    });

    act(() => {
      window.dispatchEvent(first);
    });

    expect(first.defaultPrevented).toBe(true);
    expect(useSelectionStore.getState().selectionShape).toBe('circle');
    expect(setTool).toHaveBeenLastCalledWith('select');

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyM', shiftKey: true });
    });

    expect(useSelectionStore.getState().selectionShape).toBe('rect');
    expect(setTool).toHaveBeenCalledTimes(2);
  });

  it('does not handle Ctrl/Cmd+H marching ants in legacy keyboard shortcuts', () => {
    const toggleMarchingAntsVisibility = vi.fn();
    const handleToggleHistoryPanel = vi.fn();

    useSelectionStore.setState({
      hasSelection: true,
      toggleMarchingAntsVisibility,
    });

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleToggleHistoryPanel,
      })
    );

    const ctrlEvent = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyH',
      ctrlKey: true,
      repeat: false,
    });
    const metaEvent = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyH',
      metaKey: true,
      repeat: false,
    });

    act(() => {
      window.dispatchEvent(ctrlEvent);
      dispatchWindowKeyDown({ code: 'KeyH', ctrlKey: true, repeat: true });
      window.dispatchEvent(metaEvent);
    });

    expect(ctrlEvent.defaultPrevented).toBe(false);
    expect(metaEvent.defaultPrevented).toBe(false);
    expect(toggleMarchingAntsVisibility).not.toHaveBeenCalled();
    expect(handleToggleHistoryPanel).not.toHaveBeenCalled();
  });

  it('handles Ctrl/Cmd+Shift+H to toggle history panel and ignores repeat keydown', () => {
    const handleToggleHistoryPanel = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleToggleHistoryPanel,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyH', ctrlKey: true, shiftKey: true, repeat: false });
      dispatchWindowKeyDown({ code: 'KeyH', ctrlKey: true, shiftKey: true, repeat: true });
      dispatchWindowKeyDown({ code: 'KeyH', metaKey: true, shiftKey: true, repeat: false });
    });

    expect(handleToggleHistoryPanel).toHaveBeenCalledTimes(2);
  });

  it('handles Ctrl/Cmd+T to open free transform', () => {
    const handleOpenFreeTransform = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleOpenFreeTransform,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'KeyT', ctrlKey: true });
      dispatchWindowKeyDown({ code: 'KeyT', metaKey: true });
    });

    expect(handleOpenFreeTransform).toHaveBeenCalledTimes(2);
  });

  it('does not intercept Ctrl+T in text input', () => {
    const handleOpenFreeTransform = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleOpenFreeTransform,
      })
    );

    const input = document.createElement('input');
    document.body.appendChild(input);
    const event = dispatchInputKeyDown(input, { code: 'KeyT', ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(handleOpenFreeTransform).not.toHaveBeenCalled();
    input.remove();
  });

  it('does not intercept Ctrl+A/Z/Y/X/C/V/J in input/textarea', () => {
    const setTool = vi.fn<[ToolType], void>();
    const handleUndo = vi.fn();
    const handleRedo = vi.fn();
    const selectAll = vi.fn();
    const handleDuplicateActiveLayer = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool,
        setCurrentSize: vi.fn(),
        handleUndo,
        handleRedo,
        selectAll,
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleDuplicateActiveLayer,
      })
    );

    const input = document.createElement('input');
    document.body.appendChild(input);

    let events: KeyboardEvent[] = [];
    act(() => {
      dispatchInputKeyDown(input, { code: 'KeyB' });
      events = [
        dispatchInputKeyDown(input, { code: 'KeyA', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyZ', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyY', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyC', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyV', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyX', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyJ', ctrlKey: true }),
        dispatchInputKeyDown(input, { code: 'KeyE', ctrlKey: true }),
      ];
    });

    for (const event of events) {
      expect(event.defaultPrevented).toBe(false);
    }
    expect(setTool).not.toHaveBeenCalled();
    expect(handleUndo).not.toHaveBeenCalled();
    expect(handleRedo).not.toHaveBeenCalled();
    expect(selectAll).not.toHaveBeenCalled();
    expect(handleDuplicateActiveLayer).not.toHaveBeenCalled();

    input.remove();
  });

  it('intercepts Ctrl+Z on range input and routes to canvas undo', () => {
    const handleUndo = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo,
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    document.body.appendChild(rangeInput);

    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyZ',
      ctrlKey: true,
    });
    act(() => {
      rangeInput.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(handleUndo).toHaveBeenCalledTimes(1);
    rangeInput.remove();
  });

  it('does not intercept Ctrl+H in input/textarea', () => {
    const handleToggleHistoryPanel = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleToggleHistoryPanel,
      })
    );

    const input = document.createElement('input');
    document.body.appendChild(input);

    const event = dispatchInputKeyDown(input, { code: 'KeyH', ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(handleToggleHistoryPanel).not.toHaveBeenCalled();

    input.remove();
  });

  it('handles Ctrl+A on window: selectAll + preventDefault', () => {
    const selectAll = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll,
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      code: 'KeyA',
      ctrlKey: true,
    });

    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(selectAll).toHaveBeenCalledWith(100, 100);
  });

  it('records selection history on Ctrl+A / Ctrl+D when selection changes', () => {
    useHistoryStore.getState().clear();

    const pushSelectionSpy = vi.fn();
    const originalPushSelection = useHistoryStore.getState().pushSelection;

    const originalCreateSnapshot = useSelectionStore.getState().createSnapshot;
    const createSnapshotSpy = vi.fn<[], SelectionSnapshot>();

    const beforeA: SelectionSnapshot = {
      hasSelection: false,
      selectionMask: null,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: null,
      marchingAntsOutline: null,
    };
    const afterMaskA = new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1);
    const afterA: SelectionSnapshot = {
      hasSelection: true,
      selectionMask: afterMaskA,
      selectionMaskPending: false,
      selectionPath: [[{ x: 0, y: 0, type: 'polygonal' }]],
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      marchingAntsOutline: null,
    };

    const beforeD: SelectionSnapshot = afterA;
    const afterD: SelectionSnapshot = {
      hasSelection: false,
      selectionMask: null,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: null,
      marchingAntsOutline: null,
    };

    createSnapshotSpy
      .mockReturnValueOnce(beforeA)
      .mockReturnValueOnce(afterA)
      .mockReturnValueOnce(beforeD)
      .mockReturnValueOnce(afterD);

    useHistoryStore.setState({ pushSelection: pushSelectionSpy });
    useSelectionStore.setState({ createSnapshot: createSnapshotSpy });

    let unmount: (() => void) | null = null;
    try {
      const hook = renderHook(() =>
        useKeyboardShortcuts({
          currentTool: 'brush',
          currentSize: 50,
          setTool: vi.fn(),
          setCurrentSize: vi.fn(),
          handleUndo: vi.fn(),
          handleRedo: vi.fn(),
          selectAll: vi.fn(),
          deselectAll: vi.fn(),
          cancelSelection: vi.fn(),
          width: 100,
          height: 100,
          setIsPanning: vi.fn(),
          panStartRef: { current: null },
        })
      );
      unmount = hook.unmount;

      act(() => {
        dispatchWindowKeyDown({ code: 'KeyA', ctrlKey: true });
        dispatchWindowKeyDown({ code: 'KeyD', ctrlKey: true });
      });

      expect(pushSelectionSpy).toHaveBeenCalledTimes(2);
      expect(pushSelectionSpy).toHaveBeenNthCalledWith(1, beforeA);
      expect(pushSelectionSpy).toHaveBeenNthCalledWith(2, beforeD);
    } finally {
      unmount?.();
      act(() => {
        useHistoryStore.setState({ pushSelection: originalPushSelection });
        useSelectionStore.setState({ createSnapshot: originalCreateSnapshot });
      });
    }
  });

  it('routes Escape to floating-session cancel instead of selection cancel', () => {
    const cancelSelection = vi.fn();
    const onBeforeSelectionMutation = vi.fn();
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 2;
    floatingCanvas.height = 2;
    upsertFloatingSelectionSession({
      sessionId: 'floating-escape',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 2, height: 2 },
      mask: new ImageData(2, 2),
      floatingCanvas,
      offsetX: 1,
      offsetY: 1,
      canvasWidth: 10,
      canvasHeight: 10,
      revision: 1,
      historyEntryId: 'move-entry',
    });

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection,
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        onBeforeSelectionMutation,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'Escape' });
    });

    expect(onBeforeSelectionMutation).toHaveBeenCalledWith('cancel');
    expect(cancelSelection).not.toHaveBeenCalled();
  });

  it('handles Escape: cancelMove when moving, otherwise cancelSelection', () => {
    const cancelSelection = vi.fn();
    const cancelMoveSpy = vi.spyOn(useSelectionStore.getState(), 'cancelMove');

    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection,
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    act(() => {
      useSelectionStore.setState({ isMoving: true });
      dispatchWindowKeyDown({ code: 'Escape' });
    });

    expect(cancelMoveSpy).toHaveBeenCalledTimes(1);
    expect(cancelSelection).not.toHaveBeenCalled();

    cancelMoveSpy.mockClear();
    cancelSelection.mockClear();

    act(() => {
      useSelectionStore.setState({ isMoving: false });
      dispatchWindowKeyDown({ code: 'Escape' });
    });

    expect(cancelMoveSpy).not.toHaveBeenCalled();
    expect(cancelSelection).toHaveBeenCalledTimes(1);
  });

  it('uses Escape to cancel only an active fan brush stroke', () => {
    const abortCurrentStroke = vi.fn();
    const cancelSelection = vi.fn();
    const isDrawingRef = { current: true };
    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'fan-brush', currentSize: 50, setTool: vi.fn(), setCurrentSize: vi.fn(),
        handleUndo: vi.fn(), handleRedo: vi.fn(), selectAll: vi.fn(), deselectAll: vi.fn(),
        cancelSelection, width: 100, height: 100, setIsPanning: vi.fn(), panStartRef: { current: null },
        abortCurrentStroke, isDrawingRef,
      })
    );

    act(() => dispatchWindowKeyDown({ code: 'Escape' }));
    expect(abortCurrentStroke).toHaveBeenCalledTimes(1);
    expect(cancelSelection).not.toHaveBeenCalled();

    isDrawingRef.current = false;
    act(() => dispatchWindowKeyDown({ code: 'Escape' }));
    expect(abortCurrentStroke).toHaveBeenCalledTimes(1);
    expect(cancelSelection).toHaveBeenCalledTimes(1);
  });

  it('does not consume Space inside editable fields in unified shortcut mode', () => {
    useShortcutStore.setState({ initialized: true });
    const input = document.createElement('textarea');
    document.body.appendChild(input);

    const { result } = renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    const event = dispatchInputKeyDown(input, { code: 'Space', key: ' ' });

    expect(event.defaultPrevented).toBe(false);
    expect(result.current.spacePressed).toBe(false);
    input.remove();
  });

  it('tracks Space pressed and resets panning state on keyup', () => {
    const setIsPanning = vi.fn();
    const panStartRef = { current: null as { x: number; y: number } | null };

    const { result } = renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning,
        panStartRef,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'Space' });
    });
    expect(result.current.spacePressed).toBe(true);
    expect(result.current.spacePressedRef.current).toBe(true);

    act(() => {
      dispatchWindowKeyUp({ code: 'Space' });
    });

    expect(result.current.spacePressed).toBe(false);
    expect(result.current.spacePressedRef.current).toBe(false);
    expect(setIsPanning).toHaveBeenCalledWith(false);
    expect(panStartRef.current).toBeNull();
  });

  it('does not end an active pan when Space is released before pointerup', () => {
    const setIsPanning = vi.fn();
    const panStartRef = { current: { x: 1, y: 2 } as { x: number; y: number } | null };

    const { result } = renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning,
        panStartRef,
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'Space' });
      dispatchWindowKeyUp({ code: 'Space' });
    });

    expect(result.current.spacePressedRef.current).toBe(false);
    expect(setIsPanning).not.toHaveBeenCalled();
    expect(panStartRef.current).toEqual({ x: 1, y: 2 });
  });

  it('clears the synchronous Space state when the window loses focus', () => {
    const { result } = renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
      })
    );

    act(() => {
      dispatchWindowKeyDown({ code: 'Space' });
      window.dispatchEvent(new Event('blur'));
    });

    expect(result.current.spacePressed).toBe(false);
    expect(result.current.spacePressedRef.current).toBe(false);
  });
});

describe('merge shortcut parity (legacy fallback vs unified runtime)', () => {
  // Events are pinned to Windows semantics (ctrlKey); mac defaults are covered
  // by the registry default assertions in src/commands/registry.test.ts.
  const parityCases: Array<{
    name: string;
    init: KeyboardEventInit & { code: string };
    legacy: 'mergeSelected' | 'mergeAll' | null;
    unified: 'mergeSelected' | 'mergeAll' | null;
  }> = [
    {
      name: 'Ctrl+E',
      init: { code: 'KeyE', ctrlKey: true },
      legacy: 'mergeSelected',
      unified: 'mergeSelected',
    },
    {
      name: 'Ctrl+Alt+E',
      init: { code: 'KeyE', ctrlKey: true, altKey: true },
      legacy: 'mergeAll',
      unified: 'mergeAll',
    },
    {
      // Compatibility secondary binding (TODO(0.23.0)): unified-only by design.
      name: 'Ctrl+Alt+Shift+E',
      init: { code: 'KeyE', ctrlKey: true, altKey: true, shiftKey: true },
      legacy: null,
      unified: 'mergeAll',
    },
  ];

  const shortcutSnapshot = useShortcutStore.getState();

  type MergeCommandWindow = Window & {
    __canvasMergeSelectedLayers?: (ids?: string[]) => number;
    __canvasMergeAllLayers?: () => number;
  };

  function renderMergeHook() {
    const handleMergeSelectedLayers = vi.fn();
    const handleMergeAllLayers = vi.fn();
    renderHook(() =>
      useKeyboardShortcuts({
        currentTool: 'brush',
        currentSize: 50,
        setTool: vi.fn(),
        setCurrentSize: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        selectAll: vi.fn(),
        deselectAll: vi.fn(),
        cancelSelection: vi.fn(),
        width: 100,
        height: 100,
        setIsPanning: vi.fn(),
        panStartRef: { current: null },
        handleMergeSelectedLayers,
        handleMergeAllLayers,
      })
    );
    return { handleMergeSelectedLayers, handleMergeAllLayers };
  }

  afterEach(() => {
    const win = window as MergeCommandWindow;
    delete win.__canvasMergeSelectedLayers;
    delete win.__canvasMergeAllLayers;
    useShortcutStore.setState({
      bindings: shortcutSnapshot.defaultBindings,
      bindingLabels: shortcutSnapshot.bindingLabels,
      commandIdsByBinding: shortcutSnapshot.commandIdsByBinding,
      paletteOpen: false,
      recording: false,
      initialized: false,
    });
  });

  for (const testCase of parityCases) {
    it(`routes ${testCase.name} to ${testCase.legacy ?? 'nothing'} before initialization`, () => {
      const handlers = renderMergeHook();

      act(() => {
        dispatchWindowKeyDown(testCase.init);
      });

      expect(handlers.handleMergeSelectedLayers).toHaveBeenCalledTimes(
        testCase.legacy === 'mergeSelected' ? 1 : 0
      );
      expect(handlers.handleMergeAllLayers).toHaveBeenCalledTimes(
        testCase.legacy === 'mergeAll' ? 1 : 0
      );
    });

    it(`routes ${testCase.name} to ${testCase.unified ?? 'nothing'} after initialization`, () => {
      const handlers = renderMergeHook();
      const detachRuntime = attachShortcutRuntime();
      const mergeSelectedSpy = vi.fn();
      const mergeAllSpy = vi.fn();
      const win = window as MergeCommandWindow;
      win.__canvasMergeSelectedLayers = mergeSelectedSpy;
      win.__canvasMergeAllLayers = mergeAllSpy;
      useShortcutStore.setState({ initialized: true });

      try {
        act(() => {
          dispatchWindowKeyDown(testCase.init);
        });

        expect(mergeSelectedSpy).toHaveBeenCalledTimes(
          testCase.unified === 'mergeSelected' ? 1 : 0
        );
        expect(mergeAllSpy).toHaveBeenCalledTimes(testCase.unified === 'mergeAll' ? 1 : 0);
        // The legacy hook must yield to the consumed event: no double dispatch.
        expect(handlers.handleMergeSelectedLayers).not.toHaveBeenCalled();
        expect(handlers.handleMergeAllLayers).not.toHaveBeenCalled();
      } finally {
        detachRuntime();
      }
    });
  }
});
