import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject, RefObject } from 'react';
import type { GpuCanvasRenderer, GpuRenderableLayer, GpuTransformRenderParams } from '@/gpu';
import type { Layer } from '@/stores/document';
import { getCanvasDirtyTileSnapshot, resetCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TilingPreviewLayout } from '../tilingPreview';
import { useCanvasGpuTransformPipeline } from './useCanvasGpuTransformPipeline';

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  Object.defineProperty(canvas, 'getContext', {
    value: vi.fn(() => ({
      clearRect: vi.fn(),
    })),
  });
  return canvas;
}

function createLayer(id: string): Layer {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    isBackground: false,
  };
}

function createTransform(
  sourceCanvas: HTMLCanvasElement,
  baseLayerCanvas: HTMLCanvasElement
): GpuTransformRenderParams {
  return {
    layerId: 'active',
    sourceId: 'transform-source',
    sourceCanvas,
    baseLayerCanvas,
    sourceTextureOrigin: [0, 0],
    useSelectionMask: false,
    sourceEdgePaddingPx: 0,
    clampSourceSamplingToBounds: true,
    sourceBounds: { left: 0, top: 0, right: 1024, bottom: 512 },
    sourceBoundsSpace: 'canvas',
    quad: [0, 0, 512, 0, 512, 512, 0, 512],
    cells: [
      {
        row: 0,
        col: 0,
        inverseMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        destinationQuad: [0, 0, 512, 0, 512, 512, 0, 512],
      },
    ],
    dirtyRect: { left: 0, top: 0, right: 1024, bottom: 512 },
    quality: 'commit',
  };
}

describe('useCanvasGpuTransformPipeline', () => {
  afterEach(() => {
    resetCanvasDirtyTiles();
  });

  it('uploads the active selection mask before rendering a handed-off transform preview', () => {
    const canvas = createCanvas(64, 64);
    const selectionMask = new ImageData(64, 64);
    const setSelectionMask = vi.fn();
    const renderLayerStackFrameWithTransformPreview = vi.fn();
    const gpuRenderer = {
      setSelectionMask,
      syncLayerTilesFromCanvas: vi.fn(),
      syncLayerFromCanvas: vi.fn(),
      renderLayerStackFrameWithTransformPreview,
      releaseTransformSources: vi.fn(),
      transformSelectionMask: vi.fn(),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas, ctx: canvas.getContext('2d') })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuTransformPipeline({
        width: 64,
        height: 64,
        layers: [createLayer('active')],
        gpuDisplayActive: true,
        gpuTransformPipelineV1Enabled: true,
        canvasRef: { current: canvas } as RefObject<HTMLCanvasElement | null>,
        layerRendererRef: { current: layerRenderer } as RefObject<LayerRenderer | null>,
        gpuRendererRef: { current: gpuRenderer } as RefObject<GpuCanvasRenderer | null>,
        gpuStrokeHistoryStoreRef: { current: null },
        activeGpuTransformPreviewRef: { current: null } as MutableRefObject<null>,
        gpuCanvasClearedForCpuRef: { current: false },
        gpuTransformMetricsRef: {
          current: {
            previewFrames: 0,
            previewTotalMs: 0,
            commitCount: 0,
            commitTotalMs: 0,
            fallbackCount: 0,
            lastFallbackReason: null,
          },
        },
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY' as TilingPreviewLayout,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
      })
    );

    const transform = createTransform(canvas, canvas);
    transform.preserveExistingBase = true;
    transform.useSelectionMask = true;
    expect(
      result.current.renderGpuTransformPreview({
        activeLayerId: 'active',
        transforms: [transform],
        selectionMask,
      })
    ).toBe(true);
    expect(setSelectionMask).toHaveBeenCalledWith(selectionMask);
    expect(setSelectionMask.mock.invocationCallOrder[0]).toBeLessThan(
      renderLayerStackFrameWithTransformPreview.mock.invocationCallOrder[0] ??
        Number.MAX_SAFE_INTEGER
    );
  });

  it('reads back and tracks source-only base tiles after transform commit', async () => {
    const sourceCanvas = createCanvas(1024, 512);
    const baseLayerCanvas = createCanvas(1536, 512);
    const layerCanvas = createCanvas(1536, 512);
    const targetCtx = { clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    const syncLayerTilesFromCanvas = vi.fn();
    const commitTransform = vi.fn(() => [{ x: 0, y: 0 }]);
    const readbackTilesToLayer = vi.fn(async () => undefined);
    const markLayerDirty = vi.fn();
    const compositeAndRender = vi.fn();

    const gpuRenderer = {
      setSelectionMask: vi.fn(),
      syncLayerTilesFromCanvas,
      syncLayerFromCanvas: vi.fn(),
      commitTransform,
      readbackTilesToLayer,
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      transformSelectionMask: vi.fn(),
    } as unknown as GpuCanvasRenderer;

    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: layerCanvas, ctx: targetCtx })),
    } as unknown as LayerRenderer;

    const visibleLayers: GpuRenderableLayer[] = [
      {
        id: 'active',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        revision: 1,
      },
    ];

    const metrics = {
      previewFrames: 0,
      previewTotalMs: 0,
      commitCount: 0,
      commitTotalMs: 0,
      fallbackCount: 0,
      lastFallbackReason: null,
    };

    const { result } = renderHook(() =>
      useCanvasGpuTransformPipeline({
        width: 1536,
        height: 512,
        layers: [createLayer('active')],
        gpuDisplayActive: true,
        gpuTransformPipelineV1Enabled: true,
        canvasRef: { current: createCanvas(1536, 512) } as RefObject<HTMLCanvasElement | null>,
        layerRendererRef: { current: layerRenderer } as RefObject<LayerRenderer | null>,
        gpuRendererRef: { current: gpuRenderer } as RefObject<GpuCanvasRenderer | null>,
        gpuStrokeHistoryStoreRef: { current: null },
        activeGpuTransformPreviewRef: {
          current: null,
        } as MutableRefObject<null>,
        gpuCanvasClearedForCpuRef: { current: false },
        gpuTransformMetricsRef: {
          current: metrics,
        },
        getVisibleGpuRenderableLayers: () => visibleLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY' as TilingPreviewLayout,
        markLayerDirty,
        compositeAndRender,
      })
    );

    let committed = false;
    await act(async () => {
      committed = await result.current.commitGpuTransformWithReadback({
        layerId: 'active',
        transform: createTransform(sourceCanvas, baseLayerCanvas),
        baseLayerCanvas,
      });
    });

    expect(committed).toBe(true);
    expect(syncLayerTilesFromCanvas).toHaveBeenCalledWith('active', baseLayerCanvas, [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ]);
    expect(commitTransform).toHaveBeenCalledTimes(1);
    expect(readbackTilesToLayer).toHaveBeenCalledWith({
      layerId: 'active',
      tiles: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
      ],
      targetCtx,
    });
    expect(getCanvasDirtyTileSnapshot().active).toEqual(
      expect.arrayContaining([
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
        { x: 3, y: 0 },
        { x: 0, y: 1 },
        { x: 1, y: 1 },
        { x: 2, y: 1 },
        { x: 3, y: 1 },
        { x: 4, y: 0 },
        { x: 5, y: 0 },
        { x: 4, y: 1 },
        { x: 5, y: 1 },
      ])
    );
    expect(getCanvasDirtyTileSnapshot().active).toHaveLength(12);
    expect(markLayerDirty).toHaveBeenCalledWith('active');
    expect(compositeAndRender).toHaveBeenCalledTimes(1);
  });

  it('captures history after-state with the exact affected tile union', async () => {
    const sourceCanvas = createCanvas(512, 512);
    const baseLayerCanvas = createCanvas(1536, 512);
    const layerCanvas = createCanvas(1536, 512);
    const targetCtx = { clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    const captureLayerHistoryTiles = vi.fn(() => []);
    const finalizeStroke = vi.fn();
    const historyStore = { finalizeStroke };
    const gpuRenderer = {
      setSelectionMask: vi.fn(),
      syncLayerTilesFromCanvas: vi.fn(),
      syncLayerFromCanvas: vi.fn(),
      commitTransform: vi.fn(() => [{ x: 2, y: 0 }]),
      captureLayerHistoryTiles,
      readbackTilesToLayer: vi.fn(async () => undefined),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      transformSelectionMask: vi.fn(),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas: layerCanvas, ctx: targetCtx })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuTransformPipeline({
        width: 1536,
        height: 512,
        layers: [createLayer('active')],
        gpuDisplayActive: true,
        gpuTransformPipelineV1Enabled: true,
        canvasRef: { current: createCanvas(1536, 512) } as RefObject<HTMLCanvasElement | null>,
        layerRendererRef: { current: layerRenderer } as RefObject<LayerRenderer | null>,
        gpuRendererRef: { current: gpuRenderer } as RefObject<GpuCanvasRenderer | null>,
        gpuStrokeHistoryStoreRef: { current: historyStore } as never,
        activeGpuTransformPreviewRef: { current: null } as MutableRefObject<null>,
        gpuCanvasClearedForCpuRef: { current: false },
        gpuTransformMetricsRef: {
          current: {
            previewFrames: 0,
            previewTotalMs: 0,
            commitCount: 0,
            commitTotalMs: 0,
            fallbackCount: 0,
            lastFallbackReason: null,
          },
        },
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY' as TilingPreviewLayout,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
      })
    );
    await act(async () => {
      await result.current.commitGpuTransformWithReadback({
        layerId: 'active',
        transform: createTransform(sourceCanvas, baseLayerCanvas),
        baseLayerCanvas,
        additionalAffectedRect: { left: 512, top: 0, right: 1024, bottom: 512 },
        historyEntryId: 'move-history',
        historySnapshotMode: 'gpu',
        finalizeHistoryEntry: true,
      });
    });
    expect(captureLayerHistoryTiles).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: 'move-history',
        phase: 'after',
        tiles: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 2, y: 0 },
        ],
      })
    );
    expect(finalizeStroke).toHaveBeenCalledWith('move-history');
  });

  it('does not finalize GPU history when affected-tile readback fails', async () => {
    const canvas = createCanvas(512, 512);
    const targetCtx = { clearRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    const captureLayerHistoryTiles = vi.fn(() => []);
    const finalizeStroke = vi.fn();
    const gpuRenderer = {
      setSelectionMask: vi.fn(),
      syncLayerTilesFromCanvas: vi.fn(),
      syncLayerFromCanvas: vi.fn(),
      commitTransform: vi.fn(() => [{ x: 0, y: 0 }]),
      captureLayerHistoryTiles,
      readbackTilesToLayer: vi.fn(async () => {
        throw new Error('device lost during readback');
      }),
      renderLayerStackFrameWithTransformPreview: vi.fn(),
      releaseTransformSources: vi.fn(),
      transformSelectionMask: vi.fn(),
    } as unknown as GpuCanvasRenderer;
    const layerRenderer = {
      getLayer: vi.fn(() => ({ canvas, ctx: targetCtx })),
    } as unknown as LayerRenderer;
    const { result } = renderHook(() =>
      useCanvasGpuTransformPipeline({
        width: 512,
        height: 512,
        layers: [createLayer('active')],
        gpuDisplayActive: true,
        gpuTransformPipelineV1Enabled: true,
        canvasRef: { current: canvas } as RefObject<HTMLCanvasElement | null>,
        layerRendererRef: { current: layerRenderer } as RefObject<LayerRenderer | null>,
        gpuRendererRef: { current: gpuRenderer } as RefObject<GpuCanvasRenderer | null>,
        gpuStrokeHistoryStoreRef: { current: { finalizeStroke } } as never,
        activeGpuTransformPreviewRef: { current: null } as MutableRefObject<null>,
        gpuCanvasClearedForCpuRef: { current: false },
        gpuTransformMetricsRef: {
          current: {
            previewFrames: 0,
            previewTotalMs: 0,
            commitCount: 0,
            commitTotalMs: 0,
            fallbackCount: 0,
            lastFallbackReason: null,
          },
        },
        getVisibleGpuRenderableLayers: () => [
          { id: 'active', visible: true, opacity: 1, blendMode: 'normal', revision: 1 },
        ],
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY' as TilingPreviewLayout,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
      })
    );
    let committed = true;
    await act(async () => {
      committed = await result.current.commitGpuTransformWithReadback({
        layerId: 'active',
        transform: createTransform(canvas, canvas),
        baseLayerCanvas: canvas,
        historyEntryId: 'readback-failed-history',
        historySnapshotMode: 'gpu',
        finalizeHistoryEntry: true,
      });
    });
    expect(committed).toBe(false);
    expect(captureLayerHistoryTiles).not.toHaveBeenCalled();
    expect(finalizeStroke).not.toHaveBeenCalled();
  });
});
