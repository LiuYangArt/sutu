import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useTextureLassoHandler } from '../useTextureLassoHandler';
import type { SelectionPoint } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';

describe('useTextureLassoHandler', () => {
  it('collects a freehand path without changing selection state', async () => {
    const started = vi.fn();
    const updated = vi.fn();
    const finished = vi.fn(async (_payload: { path: SelectionPoint[] }) => true);
    const cancelled = vi.fn();
    const { result } = renderHook(() =>
      useTextureLassoHandler({
        currentTool: 'texture-lasso',
        activeLayerId: 'layer-a',
        canDrawOnActiveLayer: true,
        lifecycle: { started, updated, finished, cancelled },
      })
    );

    act(() => {
      result.current.handleTextureLassoPointerDown(10, 10, {
        button: 0,
        pointerId: 7,
      } as PointerEvent);
      result.current.handleTextureLassoPointerMove(30, 10, { pointerId: 7 } as PointerEvent);
      result.current.handleTextureLassoPointerMove(30, 30, { pointerId: 7 } as PointerEvent);
      result.current.handleTextureLassoPointerUp(10, 30, {
        reason: 'pointerup',
        pointerId: 7,
      });
    });
    await act(async () => Promise.resolve());

    expect(started).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledTimes(2);
    expect(finished).toHaveBeenCalledTimes(1);
    expect(finished.mock.calls[0]?.[0].path).toHaveLength(4);
    expect(finished.mock.calls[0]?.[0].path.every((point) => point.type === 'freehand')).toBe(true);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('does not start a new path while the previous session is finishing', () => {
    const started = vi.fn();
    const { result } = renderHook(() =>
      useTextureLassoHandler({
        currentTool: 'texture-lasso',
        activeLayerId: 'layer-a',
        canDrawOnActiveLayer: true,
        lifecycle: {
          started,
          updated: vi.fn(),
          finished: vi.fn(async () => true),
          cancelled: vi.fn(),
          isBusy: () => true,
        },
      })
    );

    expect(
      result.current.handleTextureLassoPointerDown(10, 10, {
        button: 0,
        pointerId: 8,
      } as PointerEvent)
    ).toBe(false);
    expect(started).not.toHaveBeenCalled();
  });

  it('cancels the active path on tool change', () => {
    const cancelled = vi.fn();
    const lifecycle = {
      started: vi.fn(),
      updated: vi.fn(),
      finished: vi.fn(async () => true),
      cancelled,
    };
    const { result, rerender } = renderHook(
      ({ tool }: { tool: ToolType }) =>
        useTextureLassoHandler({
          currentTool: tool,
          activeLayerId: 'layer-a',
          canDrawOnActiveLayer: true,
          lifecycle,
        }),
      { initialProps: { tool: 'texture-lasso' as ToolType } }
    );

    act(() => {
      result.current.handleTextureLassoPointerDown(10, 10, {
        button: 0,
        pointerId: 8,
      } as PointerEvent);
      rerender({ tool: 'eyedropper' });
    });

    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ reason: 'tool-change' }));
  });

  it('does not start on a locked or hidden layer', () => {
    const started = vi.fn();
    const { result } = renderHook(() =>
      useTextureLassoHandler({
        currentTool: 'texture-lasso',
        activeLayerId: 'layer-a',
        canDrawOnActiveLayer: false,
        lifecycle: {
          started,
          updated: vi.fn(),
          finished: vi.fn(async () => true),
          cancelled: vi.fn(),
        },
      })
    );

    expect(
      result.current.handleTextureLassoPointerDown(10, 10, {
        button: 0,
        pointerId: 9,
      } as PointerEvent)
    ).toBe(false);
    expect(started).not.toHaveBeenCalled();
  });
});
