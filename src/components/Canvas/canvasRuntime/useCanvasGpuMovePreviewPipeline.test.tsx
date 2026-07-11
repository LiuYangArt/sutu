import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GpuCanvasRenderer, GpuRenderableLayer, GpuStrokeHistoryStore } from '@/gpu';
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
    const setSelectionMask = vi.fn();
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas,
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources,
      setSelectionMask,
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

    const selectionMask = new ImageData(128, 96);
    let prepared: { sessionId: string; sourceId: string } | null = null;
    act(() => {
      prepared = result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'move-session',
        sourceId: 'move-session:active',
        layerId: 'active',
        sourceCanvas,
        baseLayerCanvas,
        restoreLayerCanvas: activeCanvas,
        selectionMask,
        sourceBounds: { x: 20, y: 16, width: 32, height: 24 },
        baseDirtyRect: { left: 16, top: 12, right: 56, bottom: 44 },
      });
    });
    expect(prepared).toEqual({
      sessionId: 'move-session',
      sourceId: 'move-session:active',
    });
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(setSelectionMask).toHaveBeenCalledWith(selectionMask);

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
        selectionMask: new ImageData(128, 96),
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
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
    expect(
      result.current.renderMoveSelectionGpuPreview({ sessionId: 'current', dx: 2, dy: 3 })
    ).toBe(false);
  });

  it('re-uploads the session mask before commit and clears it during cleanup', () => {
    const selectionMask = new ImageData(128, 96);
    const setSelectionMask = vi.fn();
    const commitTransform = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerHistoryTiles = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerTileSnapshot = vi.fn(() => ({ layerId: 'active', tiles: [] }));
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      destroyTileSnapshot: vi.fn(),
      captureBeforeSnapshot: vi.fn(() => ({ layerId: 'active', tiles: [] })),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(() => true),
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask,
      commitTransform,
      captureLayerHistoryTiles,
      captureLayerTileSnapshot,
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

    act(() => {
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'commit-session',
        sourceId: 'commit-session:active',
        layerId: 'active',
        sourceCanvas: createCanvas(),
        selectionMask,
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
      });
    });
    setSelectionMask.mockClear();

    const committed = result.current.commitMoveSelectionGpu({
      sessionId: 'commit-session',
      dx: 4,
      dy: 5,
    });
    expect(committed?.committedTiles).toEqual([{ x: 0, y: 0 }]);
    expect(setSelectionMask).toHaveBeenCalledWith(selectionMask);

    expect(setSelectionMask.mock.invocationCallOrder[0]).toBeLessThan(
      commitTransform.mock.invocationCallOrder[0] ?? 0
    );

    act(() => {
      result.current.clearMoveSelectionGpuPreview(['commit-session:active'], 'commit-success');
    });
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
  });

  it('reuses a retained transform source without recapturing', () => {
    const selectionMask = new ImageData(128, 96);
    const captureLayerTransformSource = vi.fn(() => true);
    const commitTransform = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerHistoryTiles = vi.fn(() => [{ x: 0, y: 0 }]);
    const captureLayerTileSnapshot = vi.fn(() => ({ layerId: 'active', tiles: [] }));
    const renderLayerStackFrameWithTransformPreview = vi.fn();
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      destroyTileSnapshot: vi.fn(),
      captureBeforeSnapshot: vi.fn(() => ({ layerId: 'active', tiles: [] })),
    };
    const gpuRenderer = {
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      commitTransform,
      captureLayerHistoryTiles,
      captureLayerTileSnapshot,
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

    act(() => {
      result.current.prepareMoveSelectionGpuPreview({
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
    const committed = result.current.commitMoveSelectionGpu({
      sessionId: 'reused-session',
      dx: 7,
      dy: 9,
    });

    expect(committed?.committedTiles).toEqual([{ x: 0, y: 0 }]);
    expect(commitTransform).toHaveBeenCalledWith(
      expect.objectContaining({
        transform: expect.objectContaining({
          moveSourceSelectionAndHole: false,
          quality: 'commit',
        }),
      })
    );
  });

  it('captures the reposition destination snapshot after restoring the previous destination', () => {
    const selectionMask = new ImageData(128, 96);
    const previousDestBeforeTiles = {
      layerId: 'active',
      tiles: [{ coord: { x: 0, y: 0 }, texture: null }],
    };
    const destBeforeTiles = {
      layerId: 'active',
      tiles: [{ coord: { x: 1, y: 0 }, texture: null }],
    };
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      destroyTileSnapshot: vi.fn(),
    };
    const gpuRenderer = {
      captureLayerTransformSource: vi.fn(() => true),
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      captureLayerHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerTileSnapshot: vi.fn(() => destBeforeTiles),
      applyHistoryTiles: vi.fn(() => [{ x: 0, y: 0 }]),
      commitTransform: vi.fn(() => [{ x: 1, y: 0 }]),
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

    act(() => {
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'reposition-fail',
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

    const committed = result.current.commitMoveSelectionGpu({
      sessionId: 'reposition-fail',
      dx: 7,
      dy: 9,
      previousDestBeforeTiles,
    });

    expect(committed?.destBeforeTiles).toBe(destBeforeTiles);
    expect(historyStore.beginStroke).toHaveBeenCalledTimes(1);
    expect(gpuRenderer.applyHistoryTiles).toHaveBeenCalledWith({
      layerId: 'active',
      tiles: previousDestBeforeTiles.tiles,
    });
    expect(gpuRenderer.captureLayerTileSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ layerId: 'active', historyStore })
    );
    expect(gpuRenderer.commitTransform).toHaveBeenCalledWith(
      expect.not.objectContaining({ historyCapture: expect.anything() })
    );
    expect(historyStore.destroyTileSnapshot).toHaveBeenCalledWith(previousDestBeforeTiles);
  });

  it('commits a reused floating source by restore, paste, then capture without recapturing or cutting a hole', () => {
    const selectionMask = new ImageData(128, 96);
    const captureLayerTransformSource = vi.fn(() => true);
    const calls: string[] = [];
    const previousDestBeforeTiles = {
      layerId: 'active',
      tiles: [{ coord: { x: 0, y: 0 }, texture: null }],
    };
    const destBeforeTiles = {
      layerId: 'active',
      tiles: [{ coord: { x: 1, y: 0 }, texture: null }],
    };
    const historyStore = {
      beginStroke: vi.fn(() => 'gpu'),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
      destroyTileSnapshot: vi.fn(),
    };
    const gpuRenderer = {
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      setSelectionMask: vi.fn(),
      captureLayerHistoryTiles: vi.fn((_params) => {
        calls.push(_params.phase === 'before' ? 'history-before' : 'history-after');
        return _params.phase === 'before' ? [{ x: 0, y: 0 }] : [{ x: 1, y: 0 }];
      }),
      applyHistoryTiles: vi.fn(() => {
        calls.push('restore');
        return [{ x: 0, y: 0 }];
      }),
      captureLayerTileSnapshot: vi.fn(() => {
        calls.push('capture');
        return destBeforeTiles;
      }),
      commitTransform: vi.fn((params) => {
        calls.push('paste');
        expect(params.transform.moveSourceSelectionAndHole).toBe(false);
        expect(params.transform.sampleSelectionMaskAtSource).toBe(true);
        expect(params.transform.skipDestinationPaste).not.toBe(true);
        expect(params.historyCapture).toBeUndefined();
        return [{ x: 1, y: 0 }];
      }),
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

    act(() => {
      result.current.prepareMoveSelectionGpuPreview({
        sessionId: 'reposition-session',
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
    const committed = result.current.commitMoveSelectionGpu({
      sessionId: 'reposition-session',
      dx: 7,
      dy: 9,
      previousDestBeforeTiles,
    });

    expect(committed?.destBeforeTiles).toBe(destBeforeTiles);
    expect(calls).toEqual(['history-before', 'restore', 'capture', 'paste', 'history-after']);
    expect(historyStore.destroyTileSnapshot).toHaveBeenCalledWith(previousDestBeforeTiles);
    expect(historyStore.finalizeStroke).toHaveBeenCalledWith(committed?.entryId);
  });
  it('restores active layer tiles and releases the source when prepare rendering throws', () => {
    const originalCanvas = createCanvas();
    const cutoutCanvas = createCanvas();
    const syncLayerTilesFromCanvas = vi.fn();
    const captureLayerTransformSource = vi.fn(() => true);
    const releaseTransformSources = vi.fn();
    const setSelectionMask = vi.fn();
    const gpuRenderer = {
      syncLayerTilesFromCanvas,
      captureLayerTransformSource,
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview: vi.fn(() => {
        throw new Error('render failed');
      }),
      releaseTransformSources,
      setSelectionMask,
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
        selectionMask: new ImageData(128, 96),
        sourceBounds: { x: 8, y: 8, width: 16, height: 16 },
        baseDirtyRect: null,
      })
    ).toThrow('Failed to prepare GPU move preview failed for layer active');
    expect(syncLayerTilesFromCanvas).not.toHaveBeenCalled();
    expect(releaseTransformSources).toHaveBeenCalledWith(['failed:active']);
    expect(setSelectionMask).toHaveBeenLastCalledWith(null);
  });
});
