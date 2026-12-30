import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCanvasGpuViewportSync } from './useCanvasGpuViewportSync';
import type { GpuCanvasRenderer } from '@/gpu';

describe('useCanvasGpuViewportSync', () => {
  it('syncs Swapchain physical size, viewportTransform, visibleDocRect, and skysphere3d mode', () => {
    const container = document.createElement('div');
    container.getBoundingClientRect = vi.fn(
      () =>
        ({
          left: 0,
          top: 0,
          width: 1000,
          height: 600,
          right: 1000,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
    const gpuCanvas = document.createElement('canvas');
    let presSize = { width: 1, height: 1 };
    const getPresentationSize = vi.fn(() => presSize);
    const setPresentationSize = vi.fn((w: number, h: number) => {
      presSize = { width: w, height: h };
    });
    const setViewportTransform = vi.fn(() => true);
    const setSkyspherePanoramaEnabled = vi.fn(() => false);
    const setVisibleDocRect = vi.fn((_rect: unknown) => true);
    const compositeAndRender = vi.fn();
    const isDrawingRef = { current: false };
    const gpuRendererRef = {
      current: {
        getPresentationSize,
        setPresentationSize,
        setViewportTransform,
        setSkyspherePanoramaEnabled,
        setVisibleDocRect,
      } as unknown as GpuCanvasRenderer,
    };
    const containerRef = { current: container };
    const gpuCanvasRef = { current: gpuCanvas };

    const { rerender } = renderHook(
      (props: { offsetX: number; spherePreviewEnabled: boolean; dpr: number }) =>
        useCanvasGpuViewportSync({
          containerRef,
          gpuCanvasRef,
          gpuRendererRef,
          gpuAvailable: true,
          gpuDisplayActive: true,
          isDrawingRef,
          width: 6000,
          height: 6000,
          offsetX: props.offsetX,
          offsetY: -500,
          displayScale: 1,
          devicePixelRatio: props.dpr,
          spherePreviewEnabled: props.spherePreviewEnabled,
          compositeAndRender,
        }),
      { initialProps: { offsetX: -500, spherePreviewEnabled: false, dpr: 1.5 } }
    );

    expect(setPresentationSize).toHaveBeenCalledWith(1500, 900);
    expect(setViewportTransform).toHaveBeenCalledWith({
      offsetX: -500,
      offsetY: -500,
      displayScale: 1,
      dpr: 1.5,
      viewportWidth: 1000,
      viewportHeight: 600,
    });
    expect(gpuCanvas.dataset.presentationMode).toBe('viewport');
    expect(gpuCanvas.dataset.viewportDpr).toBe('1.5');

    expect(setVisibleDocRect).toHaveBeenCalled();
    const firstRect = setVisibleDocRect.mock.calls[0]?.[0];
    expect(firstRect).toEqual({
      left: 500 - 16,
      top: 500 - 16,
      right: 1500 + 16,
      bottom: 1100 + 16,
    });
    expect(compositeAndRender).toHaveBeenCalledWith({ skipTilingPreviewRefresh: true });

    // Pan while drawing: updates viewportTransform & visibleDocRect without hijacking stroke loop
    isDrawingRef.current = true;
    setVisibleDocRect.mockClear();
    compositeAndRender.mockClear();
    rerender({ offsetX: -1200, spherePreviewEnabled: false, dpr: 1.5 });
    expect(setVisibleDocRect).toHaveBeenCalledTimes(1);
    expect(compositeAndRender).not.toHaveBeenCalled();

    // Skysphere 3D mode enables offscreen panorama and clears visibleDocRect to null
    isDrawingRef.current = false;
    setVisibleDocRect.mockClear();
    setSkyspherePanoramaEnabled.mockClear();
    rerender({ offsetX: -1200, spherePreviewEnabled: true, dpr: 1.5 });
    expect(setSkyspherePanoramaEnabled).toHaveBeenCalledWith(true);
    expect(setVisibleDocRect).toHaveBeenCalledWith(null);
  });
});
