import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSelectionHandler } from '../useSelectionHandler';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import type { SelectionPoint } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';

function createAltEvent(type: 'keydown' | 'keyup'): KeyboardEvent {
  return new KeyboardEvent(type, {
    code: 'AltLeft',
    key: 'Alt',
    bubbles: true,
    cancelable: true,
  });
}

function createModifierEvent(type: 'keydown' | 'keyup', key: 'Control' | 'Shift'): KeyboardEvent {
  return new KeyboardEvent(type, {
    code: `${key}Left`,
    key,
    bubbles: true,
    cancelable: true,
  });
}

function resetSelectionState(): void {
  useSelectionStore.getState().deselectAll();
  useSelectionStore.getState().setSelectionMode('new');
  useSelectionStore.getState().setLassoMode('freehand');
  useSelectionStore.getState().setSelectionShape('rect');
}

function createSpaceEvent(type: 'keydown' | 'keyup'): KeyboardEvent {
  return new KeyboardEvent(type, {
    code: 'Space',
    key: ' ',
    bubbles: true,
    cancelable: true,
  });
}

function getCreationBounds(): { minX: number; minY: number; maxX: number; maxY: number } {
  const points = useSelectionStore.getState().creationPoints;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

function resetTestTimers(): void {
  vi.clearAllTimers();
  vi.useRealTimers();
}

describe('useSelectionHandler', () => {
  beforeEach(() => {
    resetTestTimers();
    useDocumentStore.getState().reset();
    useDocumentStore.setState({ width: 256, height: 256 });
    useHistoryStore.getState().clear();
    resetSelectionState();

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement
    ) {
      return {
        fillStyle: '#ffffff',
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        quadraticCurveTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        closePath: vi.fn(),
        fill: vi.fn(),
        getImageData: vi.fn((_x = 0, _y = 0, w?: number, h?: number) => {
          const width = Math.max(1, Math.floor(w ?? this.width ?? 1));
          const height = Math.max(1, Math.floor(h ?? this.height ?? 1));
          return new ImageData(new Uint8ClampedArray(width * height * 4), width, height);
        }),
      } as unknown as CanvasRenderingContext2D;
    } as unknown as HTMLCanvasElement['getContext']);
  });

  afterEach(() => {
    act(() => {
      useSelectionStore.getState().deselectAll();
    });
    resetTestTimers();
    vi.restoreAllMocks();
  });

  it('离开选区工具时会自动完成当前 lasso 选区', () => {
    const { result, rerender } = renderHook(
      ({ tool }) => useSelectionHandler({ currentTool: tool, scale: 1 }),
      { initialProps: { tool: 'lasso' as ToolType } }
    );

    act(() => {
      result.current.handleSelectionPointerDown(20, 20, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(80, 20, {} as PointerEvent);
      result.current.handleSelectionPointerMove(80, 80, {} as PointerEvent);
      result.current.handleSelectionPointerMove(20, 80, {} as PointerEvent);
    });

    expect(useSelectionStore.getState().isCreating).toBe(true);

    act(() => {
      rerender({ tool: 'brush' as ToolType });
    });

    const state = useSelectionStore.getState();
    expect(state.isCreating).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath.length).toBeGreaterThan(0);
  });

  it('lasso texture 生命周期锁定 session、pointer 和 layer，抬笔后恢复原选区', async () => {
    useSelectionStore.getState().selectAll(256, 256);
    const selectionBefore = useSelectionStore.getState().createSnapshot();
    const started = vi.fn();
    const updated = vi.fn((_payload: unknown) => undefined);
    const finished = vi.fn(async (_payload: unknown) => true);
    const cancelled = vi.fn();
    const { result, rerender } = renderHook(
      ({ layerId }) =>
        useSelectionHandler({
          currentTool: 'lasso',
          scale: 1,
          lassoTextureLayerId: layerId,
          lassoTextureLifecycle: { started, updated, finished, cancelled },
        }),
      { initialProps: { layerId: 'layer-a' } }
    );

    act(() => {
      result.current.handleSelectionPointerDown(20, 20, {
        pointerId: 41,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(80, 20, { pointerId: 99 } as PointerEvent);
      expect(updated).not.toHaveBeenCalled();
      result.current.handleSelectionPointerMove(80, 20, { pointerId: 41 } as PointerEvent);
      rerender({ layerId: 'layer-b' });
      result.current.handleSelectionPointerMove(80, 80, { pointerId: 41 } as PointerEvent);
    });

    const startedPayload = started.mock.calls[0]?.[0];
    expect(startedPayload).toMatchObject({ sessionId: 1, pointerId: 41, layerId: 'layer-a' });
    expect(updated).toHaveBeenCalled();
    expect(updated.mock.calls[updated.mock.calls.length - 1]?.[0]).toMatchObject({
      sessionId: 1,
      pointerId: 41,
      layerId: 'layer-a',
    });

    act(() => {
      window.dispatchEvent(createAltEvent('keydown'));
      window.dispatchEvent(createAltEvent('keyup'));
    });
    expect(finished).not.toHaveBeenCalled();

    act(() => {
      result.current.handleSelectionPointerUp(80, 80, { reason: 'pointerup', pointerId: 41 });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(finished).toHaveBeenCalledTimes(1);
    expect(finished.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 1,
      pointerId: 41,
      layerId: 'layer-a',
    });
    expect(cancelled).not.toHaveBeenCalled();
    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(selectionBefore.hasSelection);
    expect(state.selectionMask).toBe(selectionBefore.selectionMask);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it('lasso texture cancel 和 lostcapture 只取消匹配 session，尾随事件 no-op', async () => {
    const started = vi.fn();
    const updated = vi.fn();
    const finished = vi.fn(async () => true);
    const cancelled = vi.fn();
    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'lasso',
        scale: 1,
        lassoTextureLayerId: 'layer-a',
        lassoTextureLifecycle: { started, updated, finished, cancelled },
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        pointerId: 51,
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 10, {} as PointerEvent);
      result.current.handleSelectionPointerMove(50, 50, {} as PointerEvent);
      result.current.handleSelectionPointerUp(50, 50, {
        reason: 'pointercancel',
        pointerId: 99,
      });
    });
    expect(cancelled).not.toHaveBeenCalled();

    act(() => {
      result.current.handleSelectionPointerUp(50, 50, {
        reason: 'pointercancel',
        pointerId: 51,
      });
      result.current.handleSelectionPointerUp(50, 50, {
        reason: 'lostpointercapture',
        pointerId: 51,
      });
    });

    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(cancelled.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 1,
      pointerId: 51,
      layerId: 'layer-a',
      reason: 'pointercancel',
    });
    expect(finished).not.toHaveBeenCalled();
  });

  it('选区工具下 Alt 按键会阻止默认行为，避免系统菜单抢焦点', () => {
    const { rerender } = renderHook(
      ({ tool }) => useSelectionHandler({ currentTool: tool, scale: 1 }),
      { initialProps: { tool: 'select' as ToolType } }
    );

    const altDown = createAltEvent('keydown');
    const altUp = createAltEvent('keyup');

    act(() => {
      window.dispatchEvent(altDown);
      window.dispatchEvent(altUp);
    });

    expect(altDown.defaultPrevented).toBe(true);
    expect(altUp.defaultPrevented).toBe(true);

    rerender({ tool: 'brush' as ToolType });

    const brushAltDown = createAltEvent('keydown');

    act(() => {
      window.dispatchEvent(brushAltDown);
    });

    expect(brushAltDown.defaultPrevented).toBe(false);
  });

  it('窗口失焦时会重置 Alt 状态，避免 lasso 卡在 polygonal 模式', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'lasso', scale: 1 }));

    const altDown = createAltEvent('keydown');

    act(() => {
      window.dispatchEvent(altDown);
    });
    expect(result.current.effectiveLassoMode).toBe('polygonal');

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.effectiveLassoMode).toBe('freehand');
  });

  it('丢失 Alt keyup 后，新 PointerEvent 会校准状态并正常提交自由套索', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'lasso', scale: 1 }));

    act(() => {
      window.dispatchEvent(createAltEvent('keydown'));
    });
    expect(result.current.effectiveLassoMode).toBe('polygonal');

    act(() => {
      result.current.handleSelectionPointerDown(20, 20, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(80, 20, {} as PointerEvent);
      result.current.handleSelectionPointerMove(80, 80, {} as PointerEvent);
      result.current.handleSelectionPointerMove(20, 80, {} as PointerEvent);
      result.current.handleSelectionPointerUp(20, 80);
    });

    const state = useSelectionStore.getState();
    expect(result.current.effectiveLassoMode).toBe('freehand');
    expect(state.isCreating).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath.length).toBeGreaterThan(0);
  });

  it.each(['Control', 'Shift'] as const)(
    '从 artboard 进入 canvas 后由 PointerEvent 清除残留 %s 状态',
    (modifier) => {
      const { result } = renderHook(() => useSelectionHandler({ currentTool: 'lasso', scale: 1 }));

      act(() => {
        window.dispatchEvent(createModifierEvent('keydown', modifier));
        result.current.handleSelectionPointerDown(20, 20, {
          altKey: false,
          shiftKey: false,
          ctrlKey: false,
        } as PointerEvent);
      });

      expect(useSelectionStore.getState().selectionMode).toBe('new');
    }
  );

  it('外部取消 lasso 创建后会同步清理手势状态', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'lasso', scale: 1 }));

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(30, 20, {} as PointerEvent);
      useSelectionStore.getState().cancelSelection();
    });

    act(() => {
      window.dispatchEvent(createAltEvent('keydown'));
    });

    expect(useSelectionStore.getState().creationPoints).toEqual([]);

    act(() => {
      window.dispatchEvent(createAltEvent('keyup'));
    });

    act(() => {
      result.current.handleSelectionPointerDown(40, 40, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(80, 40, {} as PointerEvent);
      result.current.handleSelectionPointerMove(80, 80, {} as PointerEvent);
      result.current.handleSelectionPointerMove(40, 80, {} as PointerEvent);
      result.current.handleSelectionPointerUp(40, 80);
    });

    expect(useSelectionStore.getState().hasSelection).toBe(true);
  });

  it('Alt 拖拽切换到 freehand 后，后续 move 不应重复插入 polygonal 锚点', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'lasso', scale: 1 }));

    act(() => {
      window.dispatchEvent(createAltEvent('keydown'));

      result.current.handleSelectionPointerDown(10, 10, {
        altKey: true,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);

      // 第一次 move 仅记录拖拽起点；第二次触发 polygonal -> freehand 切换
      result.current.handleSelectionPointerMove(20, 20, {} as PointerEvent);
      result.current.handleSelectionPointerMove(30, 30, {} as PointerEvent);

      // 切换后应持续记录 freehand 点，而不是再次注入 polygonal 锚点
      result.current.handleSelectionPointerMove(40, 40, {} as PointerEvent);
      result.current.handleSelectionPointerMove(50, 50, {} as PointerEvent);
    });

    const path = useSelectionStore.getState().creationPoints;
    expect(path.map((p) => p.type)).toEqual([
      'polygonal',
      'polygonal',
      'freehand',
      'freehand',
      'freehand',
    ]);
  });

  it('自动填色回调成功时，不额外写入 selection 历史', async () => {
    const onSelectionCommitted = vi.fn(async () => true);
    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'select',
        scale: 1,
        onSelectionCommitted,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(80, 60, {} as PointerEvent);
      result.current.handleSelectionPointerUp(80, 60);
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(onSelectionCommitted).toHaveBeenCalledTimes(1);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it('提交选区时会先触发 onSelectionCommitStart 以锁定预览路径', () => {
    const onSelectionCommitStart = vi.fn();
    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'select',
        scale: 1,
        onSelectionCommitStart,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(64, 48, {} as PointerEvent);
      result.current.handleSelectionPointerUp(64, 48);
    });

    expect(onSelectionCommitStart).toHaveBeenCalledTimes(1);
    const payload = onSelectionCommitStart.mock.calls[0]?.[0] as
      | { path: Array<{ x: number; y: number }>; mode: string }
      | undefined;
    expect(payload?.path.length).toBeGreaterThanOrEqual(3);
    expect(payload?.mode).toBe('new');
  });

  it('allows marquee preview outside canvas and clips final selection on commit', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'select', scale: 1 }));

    act(() => {
      result.current.handleSelectionPointerDown(100, 120, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(420, -30, {} as PointerEvent);
    });

    const creatingState = useSelectionStore.getState();
    expect(creatingState.creationPoints.some((point) => point.x > 256 || point.y < 0)).toBe(true);

    act(() => {
      result.current.handleSelectionPointerUp(420, -30);
    });

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.selectionPath).toHaveLength(1);
    const contour = state.selectionPath[0] ?? [];
    expect(
      contour.every((point) => point.x >= 0 && point.x <= 256 && point.y >= 0 && point.y <= 256)
    ).toBe(true);
    expect(state.bounds).toEqual({
      x: 100,
      y: 0,
      width: 156,
      height: 120,
    });
  });

  it('矩形选区在拖拽中按住 Space 会整体移动，松开后继续调整大小', () => {
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'select', scale: 1 }));

    act(() => {
      result.current.handleSelectionPointerDown(10, 20, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 70, {} as PointerEvent);
    });

    expect(getCreationBounds()).toEqual({
      minX: 10,
      minY: 20,
      maxX: 50,
      maxY: 70,
    });

    act(() => {
      window.dispatchEvent(createSpaceEvent('keydown'));
      result.current.handleSelectionPointerMove(60, 90, {} as PointerEvent);
    });

    expect(getCreationBounds()).toEqual({
      minX: 20,
      minY: 40,
      maxX: 60,
      maxY: 90,
    });

    act(() => {
      window.dispatchEvent(createSpaceEvent('keyup'));
      result.current.handleSelectionPointerMove(80, 110, {} as PointerEvent);
      result.current.handleSelectionPointerUp(80, 110);
    });

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({
      x: 20,
      y: 40,
      width: 60,
      height: 70,
    });
  });

  it('圆形选区复用相同的 Space 平移交互', () => {
    useSelectionStore.getState().setSelectionShape('circle');
    const { result } = renderHook(() => useSelectionHandler({ currentTool: 'select', scale: 1 }));

    act(() => {
      result.current.handleSelectionPointerDown(20, 30, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(70, 90, {} as PointerEvent);
      window.dispatchEvent(createSpaceEvent('keydown'));
      result.current.handleSelectionPointerMove(90, 120, {} as PointerEvent);
    });

    expect(getCreationBounds()).toEqual({
      minX: 40,
      minY: 60,
      maxX: 90,
      maxY: 120,
    });

    act(() => {
      window.dispatchEvent(createSpaceEvent('keyup'));
      result.current.handleSelectionPointerMove(100, 140, {} as PointerEvent);
      result.current.handleSelectionPointerUp(100, 140);
    });

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({
      x: 40,
      y: 60,
      width: 60,
      height: 80,
    });
  });

  it('自动填色回调失败时，回退为 selection 历史记录', async () => {
    const onSelectionCommitted = vi.fn(async () => false);
    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'select',
        scale: 1,
        onSelectionCommitted,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(12, 12, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(70, 50, {} as PointerEvent);
      result.current.handleSelectionPointerUp(70, 50);
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(onSelectionCommitted).toHaveBeenCalledTimes(1);
    const undoStack = useHistoryStore.getState().undoStack;
    const lastEntry = undoStack[undoStack.length - 1];
    expect(lastEntry?.type).toBe('selection');
  });

  it('lasso 长按达到阈值后会触发 spline 会话，而 pointerup 不再直接提交选区', () => {
    vi.useFakeTimers();
    let splineEditingActive = false;
    const startLassoSplineSession = vi.fn(async () => {
      splineEditingActive = true;
      return true;
    });

    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'lasso',
        scale: 1,
        splineHoldDurationMs: 200,
        startLassoSplineSession,
        isLassoSplineEditingActive: () => splineEditingActive,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 10, {} as PointerEvent);
      result.current.handleSelectionPointerMove(50, 50, {} as PointerEvent);
      result.current.handleSelectionPointerMove(10, 50, {} as PointerEvent);
      vi.advanceTimersByTime(220);
    });

    expect(startLassoSplineSession).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.handleSelectionPointerUp(10, 50);
    });

    const state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(false);
    expect(state.isCreating).toBe(true);
    vi.useRealTimers();
  });

  it('lasso 长按静止优先按物理屏幕坐标判定，避免缩放下被画布坐标抖动重置', () => {
    vi.useFakeTimers();
    let splineEditingActive = false;
    const startLassoSplineSession = vi.fn(async () => {
      splineEditingActive = true;
      return true;
    });

    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'lasso',
        scale: 4,
        splineHoldDurationMs: 200,
        startLassoSplineSession,
        isLassoSplineEditingActive: () => splineEditingActive,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
        clientX: 100,
        clientY: 100,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 10, {
        clientX: 120,
        clientY: 100,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 50, {
        clientX: 120,
        clientY: 120,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(57, 50, {
        clientX: 122,
        clientY: 120,
      } as PointerEvent);
      vi.advanceTimersByTime(220);
    });

    expect(startLassoSplineSession).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('Alt + polygonal lasso 长按也能进入 spline 会话', () => {
    vi.useFakeTimers();
    let splineEditingActive = false;
    const startLassoSplineSession = vi.fn(async () => {
      splineEditingActive = true;
      return true;
    });

    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'lasso',
        scale: 1,
        splineHoldDurationMs: 200,
        startLassoSplineSession,
        isLassoSplineEditingActive: () => splineEditingActive,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
    });

    act(() => {
      useSelectionStore.setState((state) => ({
        ...state,
        isCreating: true,
        creationStart: { x: 10, y: 10, type: 'polygonal' },
        creationPoints: [
          { x: 10, y: 10, type: 'polygonal' },
          { x: 60, y: 10, type: 'polygonal' },
          { x: 60, y: 60, type: 'polygonal' },
        ],
        previewPoint: null,
      }));
      window.dispatchEvent(createAltEvent('keydown'));
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: true,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      vi.advanceTimersByTime(220);
    });

    expect(startLassoSplineSession).toHaveBeenCalledTimes(1);
    const splineSessionCalls = startLassoSplineSession.mock.calls as unknown as Array<
      [SelectionPoint[]]
    >;
    const conversionPath = splineSessionCalls[0]?.[0];
    expect(conversionPath).toEqual([
      { x: 10, y: 10, type: 'polygonal' },
      { x: 60, y: 10, type: 'polygonal' },
      { x: 60, y: 60, type: 'polygonal' },
      { x: 10, y: 10, type: 'polygonal' },
    ]);
    expect(useSelectionStore.getState().isCreating).toBe(true);
    vi.useRealTimers();
  });

  it('lasso 长按计时不会因外部 spline 回调 identity 变化而被重置', () => {
    vi.useFakeTimers();
    let splineEditingActive = false;
    const startLassoSplineSessionA = vi.fn(async () => {
      splineEditingActive = true;
      return true;
    });
    const startLassoSplineSessionB = vi.fn(async () => {
      splineEditingActive = true;
      return true;
    });

    const { result, rerender } = renderHook(
      ({
        startLassoSplineSession,
        isLassoSplineEditingActive,
      }: {
        startLassoSplineSession: (path: SelectionPoint[]) => Promise<boolean>;
        isLassoSplineEditingActive: () => boolean;
      }) =>
        useSelectionHandler({
          currentTool: 'lasso',
          scale: 1,
          splineHoldDurationMs: 200,
          startLassoSplineSession,
          isLassoSplineEditingActive,
        }),
      {
        initialProps: {
          startLassoSplineSession: startLassoSplineSessionA,
          isLassoSplineEditingActive: () => splineEditingActive,
        },
      }
    );

    act(() => {
      result.current.handleSelectionPointerDown(10, 10, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(50, 10, {} as PointerEvent);
      result.current.handleSelectionPointerMove(50, 50, {} as PointerEvent);
      result.current.handleSelectionPointerMove(10, 50, {} as PointerEvent);
      vi.advanceTimersByTime(150);
      rerender({
        startLassoSplineSession: startLassoSplineSessionB,
        isLassoSplineEditingActive: () => splineEditingActive,
      });
      vi.advanceTimersByTime(70);
    });

    const totalCallsAfterThreshold =
      startLassoSplineSessionA.mock.calls.length + startLassoSplineSessionB.mock.calls.length;
    expect(totalCallsAfterThreshold).toBe(1);

    act(() => {
      vi.advanceTimersByTime(220);
    });

    const totalCallsAfterExtraWait =
      startLassoSplineSessionA.mock.calls.length + startLassoSplineSessionB.mock.calls.length;
    expect(totalCallsAfterExtraWait).toBe(1);
    vi.useRealTimers();
  });

  it('允许 lasso spline 会话通过 commitSelectionCreationPath 走统一提交协议', async () => {
    const { result } = renderHook(() =>
      useSelectionHandler({
        currentTool: 'lasso',
        scale: 1,
      })
    );

    act(() => {
      result.current.handleSelectionPointerDown(12, 12, {
        altKey: false,
        shiftKey: false,
        ctrlKey: false,
      } as PointerEvent);
      result.current.handleSelectionPointerMove(72, 12, {} as PointerEvent);
      result.current.handleSelectionPointerMove(72, 72, {} as PointerEvent);
    });

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSelectionCreationPath([
        { x: 12, y: 12, type: 'freehand' },
        { x: 72, y: 12, type: 'freehand' },
        { x: 72, y: 72, type: 'freehand' },
        { x: 12, y: 72, type: 'freehand' },
        { x: 12, y: 12, type: 'freehand' },
      ]);
    });

    expect(committed).toBe(true);
    const state = useSelectionStore.getState();
    expect(state.isCreating).toBe(false);
    expect(state.selectionPath.length).toBeGreaterThan(0);
    expect(state.selectionMaskBuildId).toBeGreaterThan(0);
  });
});
