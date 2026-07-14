import { renderHook, act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCanvasStrokeLifecycleEffects } from './useCanvasStrokeLifecycleEffects';

describe('useCanvasStrokeLifecycleEffects', () => {
  it('anchors floating selection before preparing a canvas snapshot', async () => {
    const finalizeFloatingSelectionSession = vi.fn();
    const finishCurrentStroke = vi.fn(async () => undefined);
    renderHook(() =>
      useCanvasStrokeLifecycleEffects({
        currentTool: 'brush',
        previousLineToolRef: { current: 'brush' },
        isDrawingRef: { current: false },
        pendingEndRef: { current: false },
        finishCurrentStroke,
        finalizeFloatingSelectionSession,
      })
    );

    await act(async () => {
      await window.__prepareCanvasSnapshot?.();
    });

    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('prepare-canvas-snapshot');
    expect(finishCurrentStroke).toHaveBeenCalledTimes(1);
  });
  it('routes save preparation through the global selection mutation anchor', async () => {
    const beforeSelectionMutation = vi.fn();
    window.__canvasBeforeSelectionMutation = beforeSelectionMutation;
    const finishCurrentStroke = vi.fn(async () => undefined);
    renderHook(() =>
      useCanvasStrokeLifecycleEffects({
        currentTool: 'brush',
        previousLineToolRef: { current: 'brush' },
        isDrawingRef: { current: false },
        pendingEndRef: { current: false },
        finishCurrentStroke,
      })
    );

    await act(async () => {
      await window.__prepareCanvasSnapshot?.();
    });

    expect(beforeSelectionMutation).toHaveBeenCalledWith('prepare-canvas-snapshot');
    delete window.__canvasBeforeSelectionMutation;
  });
});
