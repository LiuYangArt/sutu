import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GpuCanvasRenderer, GpuRenderableLayer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useCanvasGpuMovePreviewPipeline } from './useCanvasGpuMovePreviewPipeline';

function createCanvas(width = 128, height = 96): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  Object.defineProperty(canvas, 'getContext', {
    value: vi.fn(() => ({ clearRect: vi.fn() })),
  });
  return canvas;
}

describe('useCanvasGpuMovePreviewPipeline', () => {
  it('uploads active base once during prepare and renders later frames without active uploads', () => {
    const activeCanvas = createCanvas();
    const otherCanvas = createCanvas();
    const sourceCanvas = createCanvas();
    const baseLayerCanvas = createCanvas();
    const visibleLayers: GpuRenderableLayer[] = [
      { id: 'other', visible: true, opacity: 1, blendMode: 'normal', revision: 3 },
      { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 7 },
    ];
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const syncLayerFromCanvas = vi.fn();
    const renderLayerStackFrameWithTransformPreview = vi.fn();
    const releaseTransformSources = vi.fn();
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources,
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn((layerId: string) => {
        if (layerId === 'active') return { canvas: activeCanvas };
        if (layerId === 'other') return { canvas: otherCanvas };
        return null;
      }),
    } as unknown as LayerRenderer;

    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: createCanvas() },
        gpuCanvasClearedForCpuRef: { current: true },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: null },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    let prepared: { sessionId: string; sourceId: string } | null = null;
    act(() => {
      prepared = result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'move-session',
        sourceId: 'move-session:active',
        layerId: 'active',
        sourceCanvas,
        baseLayerCanvas,
        restoreLayerCanvas: activeCanvas,
        sourceBounds: { x: 20, y: 16, width: 32, height: 24 },
        baseDirtyRect: { left: 16, top: 12, right: 56, bottom: 44 },
      });
    });
    expect(prepared).toEqual({
      sessionId: 'move-session',
      sourceId: 'move-session:active',
    });
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(captureLayerTransformSource).toHaveBeenCalledWith({
      sourceId: 'move-session:active',
      layerId: 'active',
      bounds: { left: 20, top: 16, right: 52, bottom: 40 },
    });

    act(() => {
      for (let frame = 1; frame <= 100; frame += 1) {
        expect(
          result.current.renderMoveSelectionGpuPreview({
            sessionId: 'move-session',
            dx: frame,
            dy: -frame,
          })
        ).toBe(true);
      }
    });

    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(syncLayerFromCanvas).toHaveBeenCalledTimes(101);
    expect(syncLayerFromCanvas).toHaveBeenCalledWith('other', otherCanvas, 3);
    expect(syncLayerFromCanvas).not.toHaveBeenCalledWith('active', expect.anything(), 7);
    expect(renderLayerStackFrameWithTransformPreview).toHaveBeenCalledTimes(101);
    const renderCalls = renderLayerStackFrameWithTransformPreview.mock.calls;
    const lastRender = renderCalls[renderCalls.length - 1]?.[0];
    expect(lastRender.transforms[0]).toMatchObject({
      sourceId: 'move-session:active',
      useSelectionMask: true,
      sourceEdgePaddingPx: 0,
      clampSourceSamplingToBounds: false,
    });
  });

  it('rejects stale sessions and releases only requested source ids', () => {
    const releaseTransformSources = vi.fn();
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources,
    } as unknown as GpuCanvasRenderer;
    const canvas = createCanvas();
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const visibleLayers: GpuRenderableLayer[] = [
      { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
    ];
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: null },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    act(() => {
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'current',
        sourceId: 'current:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas: createCanvas(),
        restoreLayerCanvas: canvas,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        baseDirtyRect: null,
      });
    });
    expect(result.current.renderMoveSelectionGpuPreview({ sessionId: 'stale', dx: 2, dy: 3 })).toBe(
      false
    );

    act(() => {
      result.current.clearMoveSelectionGpuPreview(['current:active'], 'test');
    });
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(releaseTransformSources).toHaveBeenCalledWith(['current:active']);
    expect(
      result.current.renderMoveSelectionGpuPreview({ sessionId: 'current', dx: 2, dy: 3 })
    ).toBe(false);
  });

  it('restores active layer tiles and releases the source when prepare rendering throws', () => {
    const originalCanvas = createCanvas();
    const cutoutCanvas = createCanvas();
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const releaseTransformSources = vi.fn();
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(() => {
        throw new Error('render failed');
      }),
      releaseTransformSources,
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: originalCanvas })),
    } as unknown as LayerRenderer;
    const visibleLayers: GpuRenderableLayer[] = [
      { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
    ];
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: createCanvas() },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: null },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    expect(() =>
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'failed',
        sourceId: 'failed:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas: cutoutCanvas,
        restoreLayerCanvas: originalCanvas,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        baseDirtyRect: null,
      })
    ).toThrow('Failed to prepare GPU move preview failed for layer active');
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(releaseTransformSources).toHaveBeenCalledWith(['failed:active']);
  });
});
