import {
  registerCanvasMutationGuard,
  resetCanvasMutationGuardForTests,
} from '@/stores/canvasMutationGuard';
import { renderHook, act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCanvasStrokeLifecycleEffects } from './useCanvasStrokeLifecycleEffects';

describe('useCanvasStrokeLifecycleEffects', () => {
  it('finishes an active stroke when switching between the regular and fan runtimes', () => {
    const finishCurrentStroke = vi.fn(async () => undefined);
    const previousLineToolRef = { current: 'brush' as const };
    renderHook(() =>
      useCanvasStrokeLifecycleEffects({
        currentTool: 'fan-brush',
        previousLineToolRef,
        isDrawingRef: { current: true },
        pendingEndRef: { current: false },
        finishCurrentStroke,
      })
    );
    expect(finishCurrentStroke).toHaveBeenCalledTimes(1);
  });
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
    registerCanvasMutationGuard((_, reason) => beforeSelectionMutation(reason));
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
    resetCanvasMutationGuardForTests();
  });
});
