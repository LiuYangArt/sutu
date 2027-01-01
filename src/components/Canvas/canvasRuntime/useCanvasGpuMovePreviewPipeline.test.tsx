import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GpuCanvasRenderer, GpuRenderableLayer, GpuStrokeHistoryStore } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useCanvasGpuMovePreviewPipeline } from './useCanvasGpuMovePreviewPipeline';

function createHistoryStore(): GpuStrokeHistoryStore {
  return {
    beginStroke: vi.fn(() => 'gpu'),
    finalizeStroke: vi.fn(),
    discardStroke: vi.fn(),
    getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
    getBudgetBytes: vi.fn(() => 4096),
    getBytesPerTileSnapshot: vi.fn(() => 1024),
  } as unknown as GpuStrokeHistoryStore;
}
function createCanvas(width = 128, height = 96): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  Object.defineProperty(canvas, 'getContext', {
    value: vi.fn(() => ({
      clearRect: vi.fn(),
      getImageData: vi.fn(() => new ImageData(width, height)),
    })),
  });
  return canvas;
}

describe('useCanvasGpuMovePreviewPipeline', () => {
  it('uploads active base once during prepare and renders later frames without active uploads', async () => {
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
    const setSelectionMask = vi.fn();
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources,
      setSelectionMask,
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
      applyActiveStroke: vi.fn(() => null),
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
        gpuStrokeHistoryStoreRef: { current: createHistoryStore() },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    const selectionMask = new ImageData(128, 96);
    let prepared: { sessionId: string; sourceId: string; historyEntryId: string | null } | null =
      null;
    await act(async () => {
      prepared = await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'move-session',
        sourceId: 'move-session:active',
        layerId: 'active',
        sourceCanvas,
        baseLayerCanvas,
        selectionMask,
        initialPlacementSelectionMask: selectionMask,
        sourceBounds: { x: 20, y: 16, width: 32, height: 24 },
      });
    });
    expect(prepared).toMatchObject({
      sessionId: 'move-session',
      sourceId: 'move-session:active',
      historyEntryId: expect.any(String),
    });
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(setSelectionMask).toHaveBeenCalledWith(
      selectionMask,
      { left: 20, top: 16, right: 52, bottom: 40 },
      null
    );
    const firstPreviewTransform =
      renderLayerStackFrameWithTransformPreview.mock.calls[0]?.[0]?.transforms[0];
    expect(firstPreviewTransform).toMatchObject({
      moveSourceSelectionAndHole: false,
      sourceBoundsSpace: 'source-local',
      sourceTextureOrigin: [0, 0],
      sourceBounds: { left: 0, top: 0, right: 32, bottom: 24 },
    });
    expect(firstPreviewTransform?.quad).toEqual([20, 16, 52, 16, 52, 40, 20, 40]);

    expect(setSelectionMask.mock.invocationCallOrder[0]).toBeLessThan(
      captureLayerTransformSource.mock.invocationCallOrder[0] ?? 0
    );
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
    expect(syncLayerFromCanvas).toHaveBeenCalledTimes(102);
    expect(syncLayerFromCanvas).toHaveBeenCalledWith('active', baseLayerCanvas, 7);
    expect(syncLayerFromCanvas).toHaveBeenCalledWith('other', otherCanvas, 3);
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

  it('keeps the GPU layer authoritative when CPU readback is still pending', async () => {
    const canvas = createCanvas();
    const baseLayerCanvas = createCanvas();
    const syncLayerFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const gpuRenderer = {
      captureLayerTransformSource,
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const hasPendingGpuCpuSyncTiles = vi.fn((layerId: string) => layerId === 'active');
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: createHistoryStore() },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        hasPendingGpuCpuSyncTiles,
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 9 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    let prepared: { sessionId: string; sourceId: string; historyEntryId: string | null } | null =
      null;
    await act(async () => {
      prepared = await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'move-after-anchor',
        sourceId: 'move-after-anchor:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas,
        selectionMask: new ImageData(50, 45),
        initialPlacementSelectionMask: new ImageData(128, 96),
        sourceBounds: { x: 76, y: 47, width: 50, height: 45 },
      });
    });

    expect(prepared).toMatchObject({ sessionId: 'move-after-anchor' });
    expect(gpuRenderer.setSelectionMask).toHaveBeenLastCalledWith(
      expect.objectContaining({ width: 50, height: 45 }),
      { left: 0, top: 0, right: 50, bottom: 45 },
      null
    );
    expect(gpuRenderer.setSelectionMask).toHaveBeenCalledWith(
      expect.objectContaining({ width: 128, height: 96 }),
      { left: 76, top: 47, right: 126, bottom: 92 },
      null
    );
    expect(hasPendingGpuCpuSyncTiles).toHaveBeenCalledWith('active');
    expect(syncLayerFromCanvas).not.toHaveBeenCalledWith('active', baseLayerCanvas, 9);
    expect(captureLayerTransformSource).toHaveBeenCalledWith({
      sourceId: 'move-after-anchor:active',
      layerId: 'active',
      bounds: { left: 76, top: 47, right: 126, bottom: 92 },
    });
  });
  it('rejects stale sessions and releases only requested source ids', async () => {
    const releaseTransformSources = vi.fn();
    const setSelectionMask = vi.fn();
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources,
      setSelectionMask,
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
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
        gpuStrokeHistoryStoreRef: { current: createHistoryStore() },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'current',
        sourceId: 'current:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas: createCanvas(),
        selectionMask: new ImageData(128, 96),
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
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
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
    expect(
      result.current.renderMoveSelectionGpuPreview({ sessionId: 'current', dx: 2, dy: 3 })
    ).toBe(false);
  });

  it('re-uploads the session mask before commit and clears it during cleanup', async () => {
    const selectionMask = new ImageData(128, 96);
    const setSelectionMask = vi.fn();
    const commitTransform = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerHistoryTiles = vi.fn(() => [{ x: 0, y: 0 }]);
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(() => true),
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask,
      commitTransform,
      captureLayerHistoryTiles,
    } as unknown as GpuCanvasRenderer;
    const canvas = createCanvas();
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'commit-session',
        sourceId: 'commit-session:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        selectionMask,
        initialPlacementSelectionMask: selectionMask,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        initialDx: 32,
      });
    });
    setSelectionMask.mockClear();
    commitTransform.mockClear();

    const committed = result.current.anchorMoveSelectionGpu({
      sessionId: 'commit-session',
      dx: 4,
      dy: 5,
      entryId: 'move-entry',
    });
    expect(committed?.committedTiles).toEqual([{ x: 0, y: 0 }]);
    expect(setSelectionMask).toHaveBeenCalledWith(
      selectionMask,
      { left: 8, top: 8, right: 24, bottom: 24 },
      null
    );

    expect(setSelectionMask.mock.invocationCallOrder[0]).toBeLessThan(
      commitTransform.mock.invocationCallOrder[0] ?? 0
    );

    act(() => {
      result.current.clearMoveSelectionGpuPreview(['commit-session:active'], 'commit-success');
    });
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
  });
  it('captures the initial cutout hole through commitTransform historyCapture only', async () => {
    const selectionMask = new ImageData(128, 96);
    const commitTransform = vi.fn(() => [{ x: 2, y: 0 }]);
    const captureLayerHistoryTiles = vi.fn(() => [{ x: 1, y: 0 }]);
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(() => true),
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform,
      captureLayerHistoryTiles,
    } as unknown as GpuCanvasRenderer;
    const canvas = createCanvas();
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const trackPendingGpuCpuSyncTiles = vi.fn();
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles,
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'hole-capture-session',
        sourceId: 'hole-capture-session:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        selectionMask,
        initialPlacementSelectionMask: selectionMask,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
      });
    });

    expect(captureLayerHistoryTiles).not.toHaveBeenCalled();
    expect(commitTransform).toHaveBeenCalledWith(
      expect.objectContaining({
        historyCapture: expect.objectContaining({ store: historyStore }),
        transform: expect.objectContaining({
          dirtyRect: { left: 4, top: 4, right: 28, bottom: 28 },
          skipDestinationPaste: true,
          quality: 'commit',
        }),
      })
    );
    expect(trackPendingGpuCpuSyncTiles).toHaveBeenCalledWith('active', [{ x: 2, y: 0 }]);
  });

  it('reuses a retained transform source without recapturing', async () => {
    const selectionMask = new ImageData(128, 96);
    const captureLayerTransformSource = vi.fn(() => true);
    const commitTransform = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerHistoryTiles = vi.fn(() => [{ x: 0, y: 0 }]);
    const renderLayerStackFrameWithTransformPreview = vi.fn();
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
    };
    const gpuRenderer = {
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform,
      captureLayerHistoryTiles,
    } as unknown as GpuCanvasRenderer;
    const canvas = createCanvas();
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'reused-session',
        sourceId: 'retained-source',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        selectionMask,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        reuseSourceId: 'retained-source',
        initialDx: 4,
        initialDy: 5,
      });
    });

    expect(captureLayerTransformSource).not.toHaveBeenCalled();
    expect(renderLayerStackFrameWithTransformPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        transforms: [
          expect.objectContaining({
            moveSourceSelectionAndHole: false,
            sourceBoundsSpace: 'source-local',
          }),
        ],
      })
    );
    const committed = result.current.anchorMoveSelectionGpu({
      sessionId: 'reused-session',
      dx: 7,
      dy: 9,
      entryId: 'move-entry',
    });

    expect(committed?.committedTiles).toEqual([{ x: 0, y: 0 }]);
    expect(commitTransform).toHaveBeenCalledWith(
      expect.objectContaining({
        transform: expect.objectContaining({
          moveSourceSelectionAndHole: false,
          sourceBoundsSpace: 'source-local',
          quality: 'commit',
        }),
      })
    );
  });

  it('anchors a reused floating source without recapturing or cutting another hole', async () => {
    const selectionMask = new ImageData(128, 96);
    const captureLayerTransformSource = vi.fn(() => true);
    const commitTransform = vi.fn((params) => {
      expect(params.transform.moveSourceSelectionAndHole).toBe(false);
      expect(params.transform.sampleSelectionMaskAtSource).toBe(true);
      expect(params.transform.sourceBoundsSpace).toBe('source-local');
      expect(params.transform.skipDestinationPaste).not.toBe(true);
      expect(params.historyCapture).toEqual(expect.objectContaining({ entryId: 'move-entry' }));
      return [{ x: 1, y: 0 }];
    });
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
    };
    const gpuRenderer = {
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform,
      captureLayerHistoryTiles: vi.fn(() => [{ x: 1, y: 0 }]),
    } as unknown as GpuCanvasRenderer;
    const canvas = createCanvas();
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: canvas },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'anchor-session',
        sourceId: 'retained-source',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        selectionMask,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        reuseSourceId: 'retained-source',
        initialDx: 4,
        initialDy: 5,
        historyEntryId: 'move-entry',
      });
    });

    expect(captureLayerTransformSource).not.toHaveBeenCalled();
    const anchored = result.current.anchorMoveSelectionGpu({
      sessionId: 'anchor-session',
      dx: 7,
      dy: 9,
      entryId: 'move-entry',
    });

    expect(anchored?.committedTiles).toEqual([{ x: 1, y: 0 }]);
    expect(gpuRenderer.captureLayerHistoryTiles).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'after', overwrite: true, tiles: [{ x: 1, y: 0 }] })
    );
    expect(historyStore.beginStroke).not.toHaveBeenCalled();
    expect(historyStore.finalizeStroke).toHaveBeenCalledWith('move-entry');
  });

  it('does not overwrite the initially cut hole when preparing an active floating session', async () => {
    const baseLayerCanvas = createCanvas();
    const syncLayerFromCanvas = vi.fn();
    const historyStore = {
      beginStroke: vi.fn(),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
      hasActiveStroke: vi.fn(() => true),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(),
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: baseLayerCanvas })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: createCanvas() },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 7 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'active-floating-session',
        sourceId: 'retained-source',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas,
        selectionMask: new ImageData(16, 16),
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        reuseSourceId: 'retained-source',
        initialDx: 4,
        initialDy: 5,
        historyEntryId: 'move-entry',
      });
    });

    expect(syncLayerFromCanvas).not.toHaveBeenCalledWith('active', baseLayerCanvas, 7);
    expect(historyStore.hasActiveStroke).toHaveBeenCalledWith('move-entry', 'active');
  });

  it('resyncs the active layer when rebinding a finalized reusable source', async () => {
    const baseLayerCanvas = createCanvas();
    const syncLayerFromCanvas = vi.fn();
    const historyStore = {
      beginStroke: vi.fn(),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      applyActiveStroke: vi.fn(() => null),
      getStats: vi.fn(() => ({ usedBytes: 0, budgetBytes: 4096 })),
      getBudgetBytes: vi.fn(() => 4096),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
      hasActiveStroke: vi.fn(() => false),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(),
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: baseLayerCanvas })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: createCanvas() },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore as unknown as GpuStrokeHistoryStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 7 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await act(async () => {
      await result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'finalized-floating-session',
        sourceId: 'retained-source',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas,
        selectionMask: new ImageData(16, 16),
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        reuseSourceId: 'retained-source',
        initialDx: 4,
        initialDy: 5,
        historyEntryId: 'move-entry',
      });
    });

    expect(syncLayerFromCanvas).toHaveBeenCalledWith('active', baseLayerCanvas, 7);
    expect(historyStore.hasActiveStroke).toHaveBeenCalledWith('move-entry', 'active');
  });
  it('rolls back an unfinalized active entry before discarding a failed move commit', () => {
    const activeRollback = {
      entryId: 'active-entry',
      layerId: 'active',
      direction: 'undo' as const,
      tiles: [{ coord: { x: 2, y: 3 }, texture: {} as GPUTexture }],
    };
    const applyActiveStroke = vi.fn(() => activeRollback);
    const apply = vi.fn(() => null);
    const discardStroke = vi.fn();
    const applyHistoryTiles = vi.fn(() => [{ x: 2, y: 3 }]);
    const gpuRenderer = {
      applyHistoryTiles,
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
    } as unknown as GpuCanvasRenderer;
    const historyStore = {
      applyActiveStroke,
      apply,
      discardStroke,
    } as unknown as GpuStrokeHistoryStore;
    const trackPendingGpuCpuSyncTiles = vi.fn();
    const schedulePendingGpuCpuSync = vi.fn();
    const { result } = renderHook(() =>
      useCanvasGpuMovePreviewPipeline({
        width: 128,
        height: 96,
        gpuDisplayActive: true,
        canvasRef: { current: createCanvas() },
        gpuCanvasClearedForCpuRef: { current: false },
        layerRendererRef: { current: null },
        gpuRendererRef: { current: gpuRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore },
        trackPendingGpuCpuSyncTiles,
        schedulePendingGpuCpuSync,
        getVisibleGpuRenderableLayers: () => [],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    const rollback = result.current.discardMoveSelectionGpuCommit('active-entry');

    expect(rollback).toEqual({ rolledBack: true });
    expect(applyActiveStroke).toHaveBeenCalledWith('active-entry', 'undo');
    expect(apply).not.toHaveBeenCalled();
    expect(applyHistoryTiles).toHaveBeenCalledWith({
      layerId: 'active',
      tiles: activeRollback.tiles,
    });
    expect(trackPendingGpuCpuSyncTiles).toHaveBeenCalledWith('active', [{ x: 2, y: 3 }]);
    expect(schedulePendingGpuCpuSync).toHaveBeenCalledWith('active');
    expect(discardStroke).toHaveBeenCalledWith('active-entry');
  });
  it('restores active layer tiles and releases the source when prepare rendering throws', async () => {
    const cutoutCanvas = createCanvas();
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const releaseTransformSources = vi.fn();
    const setSelectionMask = vi.fn();
    const tiles = [{ coord: { x: 0, y: 0 }, texture: {} as GPUTexture }];
    const historyStore = Object.assign(createHistoryStore(), {
      applyActiveStroke: vi.fn(() => ({ layerId: 'active', tiles })),
    });
    const applyHistoryTiles = vi.fn(() => [{ x: 0, y: 0 }]);
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      applyHistoryTiles,
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(() => {
        throw new Error('render failed');
      }),
      releaseTransformSources,
      setSelectionMask,
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: cutoutCanvas })),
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
        gpuStrokeHistoryStoreRef: { current: historyStore },
        trackPendingGpuCpuSyncTiles: vi.fn(),
        schedulePendingGpuCpuSync: vi.fn(),
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
      })
    );

    await expect(
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'failed',
        sourceId: 'failed:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        baseLayerCanvas: cutoutCanvas,
        selectionMask: new ImageData(128, 96),
        initialPlacementSelectionMask: new ImageData(128, 96),
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
      })
    ).rejects.toThrow('Failed to prepare GPU move preview failed for layer active');
    expect(applyHistoryTiles).toHaveBeenCalledWith({ layerId: 'active', tiles });
    expect(historyStore.applyActiveStroke).toHaveBeenCalledWith(expect.any(String), 'undo');
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(releaseTransformSources).toHaveBeenCalledWith(['failed:active']);
    expect(historyStore.discardStroke).toHaveBeenCalledTimes(1);
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
  });
});
