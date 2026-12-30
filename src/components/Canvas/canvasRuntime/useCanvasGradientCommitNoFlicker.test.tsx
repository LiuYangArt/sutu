import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import type { Layer } from '@/stores/document';
import { useDocumentStore } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { GpuCanvasRenderer, GpuStrokeCommitCoordinator, GpuStrokeHistoryStore } from '@/gpu';
import {
  useCanvasGradientRuntime,
  type ActiveGpuGradientPreview,
} from './useCanvasGradientRuntime';
import { useCanvasGpuSyncRuntime } from './useCanvasGpuSyncRuntime';
import { useCanvasGpuFillAndGradientCommit } from './useCanvasGpuFillAndGradientCommit';
import type { ApplyGradientToActiveLayerParams } from '../useLayerOperations';

const BASE_GRADIENT_PARAMS: ApplyGradientToActiveLayerParams = {
  start: { x: 0, y: 0 },
  end: { x: 100, y: 0 },
  shape: 'linear',
  colorStops: [
    { id: 'c0', position: 0, midpoint: 0.5, source: 'fixed', color: '#000000' },
    { id: 'c1', position: 1, midpoint: 0.5, source: 'fixed', color: '#ffffff' },
  ],
  opacityStops: [
    { id: 'o0', position: 0, midpoint: 0.5, opacity: 1 },
    { id: 'o1', position: 1, midpoint: 0.5, opacity: 1 },
  ],
  blendMode: 'normal',
  opacity: 1,
  reverse: false,
  dither: false,
  transparency: true,
  foregroundColor: '#000000',
  backgroundColor: '#ffffff',
};

function createTestLayer(id: string): Layer {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
  };
}

describe('GPU gradient preview-to-commit seamless handoff', () => {
  it('retains gradient preview across incidental compositeAndRender calls and presents committed frame before readback completes', async () => {
    const layer = createTestLayer('layer-1');
    useDocumentStore.setState({
      width: 256,
      height: 256,
      layers: [layer],
      activeLayerId: layer.id,
    });

    const events: string[] = [];
    let resolveCaptureBefore!: () => void;
    let resolveReadback!: () => void;

    const mainCanvas = document.createElement('canvas');
    mainCanvas.width = 256;
    mainCanvas.height = 256;
    vi.spyOn(mainCanvas, 'getContext').mockImplementation((() => ({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    })) as unknown as HTMLCanvasElement['getContext']);

    const layerCanvas = document.createElement('canvas');
    layerCanvas.width = 256;
    layerCanvas.height = 256;
    const layerCtx = {} as CanvasRenderingContext2D;

    const layerRenderer = {
      getLayer: vi.fn((id: string) =>
        id === layer.id
          ? {
              id: layer.id,
              canvas: layerCanvas,
              ctx: layerCtx,
              hasAllocatedCanvas: () => true,
            }
          : null
      ),
    } as unknown as LayerRenderer;

    const gpuRenderer = {
      syncLayerFromCanvas: vi.fn(),
      syncEmptyLayer: vi.fn(),
      setSelectionMask: vi.fn(),
      setLayerTilesPinned: vi.fn(),
      renderLayerStackFrameWithGradientPreview: vi.fn(() => {
        events.push('render-gradient-preview');
      }),
      renderLayerStackFrame: vi.fn(() => {
        events.push('render-layer-stack');
      }),
      commitGradient: vi.fn(() => {
        events.push('commit-gradient');
        return [{ x: 0, y: 0 }];
      }),
      readbackTilesToLayer: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('readback-start');
            resolveReadback = () => {
              events.push('readback-done');
              resolve();
            };
          })
      ),
      removeLayer: vi.fn(),
    } as unknown as GpuCanvasRenderer;

    const coordinator = {
      getReadbackMode: () => 'enabled' as const,
      setReadbackMode: vi.fn(),
    } as unknown as GpuStrokeCommitCoordinator;

    const historyStore = {
      finalizeStroke: vi.fn(),
    } as unknown as GpuStrokeHistoryStore;

    const captureBeforeImage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('capture-before-start');
          resolveCaptureBefore = () => {
            events.push('capture-before-done');
            resolve();
          };
        })
    );
    const saveStrokeToHistory = vi.fn(() => {
      events.push('save-history');
    });
    const updateThumbnail = vi.fn(() => {
      events.push('update-thumbnail');
    });

    const { result } = renderHook(() => {
      const activeGpuGradientPreviewRef = useRef<ActiveGpuGradientPreview | null>(null);
      const activeGpuTransformPreviewRef = useRef(null);
      const needsRenderRef = useRef(false);
      const layerRevisionMapRef = useRef(new Map<string, number>([[layer.id, 1]]));
      const pendingGpuCpuSyncTilesRef = useRef(new Map<string, Set<string>>());
      const pendingGpuCpuSyncLayerRef = useRef<string | null>(null);
      const pendingGpuCpuSyncRafRef = useRef<number | null>(null);
      const syncPendingGpuCpuPromiseRef = useRef<Promise<number> | null>(null);
      const isDrawingRef = useRef(false);
      const tilingPreviewStrokeEndOnlyRef = useRef(false);
      const pendingGpuHistoryEntryIdRef = useRef<string | null>('hist-1');
      const pendingMovePreviewRestoreRef = useRef(null);
      const gpuCanvasClearedForCpuRef = useRef(false);
      const requestTilingPreviewRefreshRef = useRef(() => {});
      const gradientPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);

      const syncRuntime = useCanvasGpuSyncRuntime({
        layers: [layer],
        activeLayerId: layer.id,
        gpuDisplayActive: true,
        tilingEnabled: false,
        tilingPreviewEnabled: false,
        gpuTilingPreviewRuntimeSupported: false,
        gpuHistoryEnabled: true,
        needsRenderRef,
        layerRevisionMapRef,
        pendingGpuCpuSyncTilesRef,
        pendingGpuCpuSyncLayerRef,
        pendingGpuCpuSyncRafRef,
        syncPendingGpuCpuPromiseRef,
        isDrawingRef,
        tilingPreviewStrokeEndOnlyRef,
        canvasRef: { current: mainCanvas },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuCommitCoordinatorRef: { current: coordinator },
        gpuStrokeHistoryStoreRef: { current: historyStore },
        pendingGpuHistoryEntryIdRef,
        pendingMovePreviewRestoreRef,
        activeGpuTransformPreviewRef,
        activeGpuGradientPreviewRef,
        gpuCanvasClearedForCpuRef,
        requestTilingPreviewRefreshRef,
        getGpuRenderScale: () => 1,
        clearPendingGpuHistoryEntry: vi.fn(),
      });

      const gradientRuntime = useCanvasGradientRuntime({
        width: 256,
        height: 256,
        displayScale: 1,
        gpuDisplayActive: true,
        gradientPreviewCanvasRef,
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        activeGpuGradientPreviewRef,
        hasPendingGpuCpuSyncTiles: syncRuntime.hasPendingGpuCpuSyncTiles,
        getVisibleGpuRenderableLayers: syncRuntime.getVisibleGpuRenderableLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
        compositeAndRender: syncRuntime.compositeAndRender,
      });

      const commitRuntime = useCanvasGpuFillAndGradientCommit({
        layers: [layer],
        gpuRendererRef: { current: gpuRenderer },
        layerRendererRef: { current: layerRenderer },
        gpuStrokeHistoryStoreRef: { current: historyStore },
        gpuCommitCoordinatorRef: { current: coordinator },
        activeGpuGradientPreviewRef,
        hasPendingGpuCpuSyncTiles: syncRuntime.hasPendingGpuCpuSyncTiles,
        getVisibleGpuRenderableLayers: syncRuntime.getVisibleGpuRenderableLayers,
        syncGpuLayerTilesToCpu: syncRuntime.syncGpuLayerTilesToCpu,
        trackPendingGpuCpuSyncTiles: syncRuntime.trackPendingGpuCpuSyncTiles,
        schedulePendingGpuCpuSync: syncRuntime.schedulePendingGpuCpuSync,
        captureBeforeImage,
        getCapturedStrokeHistoryMeta: () => ({
          layerId: layer.id,
          entryId: 'hist-1',
          snapshotMode: 'gpu',
        }),
        discardCapturedStrokeHistory: vi.fn(),
        saveStrokeToHistory,
        updateThumbnail,
        compositeAndRender: syncRuntime.compositeAndRender,
        clearPendingGpuHistoryEntry: vi.fn(),
      });

      return {
        ...syncRuntime,
        ...gradientRuntime,
        ...commitRuntime,
        activeGpuGradientPreviewRef,
      };
    });

    // 1. Render gradient preview (as on drag / pointerup).
    act(() => {
      result.current.renderGpuGradientPreview({
        layerId: layer.id,
        gradientParams: BASE_GRADIENT_PARAMS,
        dirtyRect: { left: 0, top: 0, right: 256, bottom: 256 },
      });
    });

    // 2. Start async GPU commit (pauses on captureBeforeImage).
    let commitPromise!: Promise<boolean>;
    act(() => {
      commitPromise = result.current.commitGradientGpu({
        ...BASE_GRADIENT_PARAMS,
        layerId: layer.id,
        dirtyRect: { left: 0, top: 0, right: 256, bottom: 256 },
      });
    });

    // 3. Incidental compositeAndRender during async history capture must NOT flash uncommitted layer stack.
    act(() => {
      result.current.compositeAndRender();
    });
    expect(gpuRenderer.renderLayerStackFrame).not.toHaveBeenCalled();
    expect(gpuRenderer.renderLayerStackFrameWithGradientPreview).toHaveBeenCalledTimes(2);

    // 4. Finish captureBeforeImage -> commitGradient runs, clears preview ref, renders committed frame BEFORE readback finishes.
    await act(async () => {
      resolveCaptureBefore();
      await Promise.resolve();
    });

    expect(result.current.activeGpuGradientPreviewRef.current).toBeNull();
    expect(events).toEqual([
      'render-gradient-preview',
      'capture-before-start',
      'render-gradient-preview',
      'capture-before-done',
      'commit-gradient',
      'render-layer-stack',
      'readback-start',
    ]);

    // 5. Finish readback.
    let applied = false;
    await act(async () => {
      resolveReadback();
      applied = await commitPromise;
    });
    expect(applied).toBe(true);
    expect(events).toEqual([
      'render-gradient-preview',
      'capture-before-start',
      'render-gradient-preview',
      'capture-before-done',
      'commit-gradient',
      'render-layer-stack',
      'readback-start',
      'readback-done',
      'save-history',
      'update-thumbnail',
    ]);
  });

  it('clears active gpu gradient preview when markLayerDirty runs for CPU fallback commit', () => {
    const layer = createTestLayer('layer-fallback');
    useDocumentStore.setState({
      width: 128,
      height: 128,
      layers: [layer],
      activeLayerId: layer.id,
    });

    const mainCanvas = document.createElement('canvas');
    mainCanvas.width = 128;
    mainCanvas.height = 128;
    vi.spyOn(mainCanvas, 'getContext').mockImplementation((() => ({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    })) as unknown as HTMLCanvasElement['getContext']);

    const layerCanvas = document.createElement('canvas');
    layerCanvas.width = 128;
    layerCanvas.height = 128;
    const layerRenderer = {
      getLayer: vi.fn(() => ({
        id: layer.id,
        canvas: layerCanvas,
        ctx: {} as CanvasRenderingContext2D,
        hasAllocatedCanvas: () => true,
      })),
    } as unknown as LayerRenderer;

    const gpuRenderer = {
      syncLayerFromCanvas: vi.fn(),
      syncEmptyLayer: vi.fn(),
      renderLayerStackFrameWithGradientPreview: vi.fn(),
      renderLayerStackFrame: vi.fn(),
      removeLayer: vi.fn(),
    } as unknown as GpuCanvasRenderer;

    const { result } = renderHook(() => {
      const activeGpuGradientPreviewRef = useRef<ActiveGpuGradientPreview | null>(null);
      const activeGpuTransformPreviewRef = useRef(null);
      const needsRenderRef = useRef(false);
      const layerRevisionMapRef = useRef(new Map<string, number>([[layer.id, 1]]));
      const pendingGpuCpuSyncTilesRef = useRef(new Map<string, Set<string>>());
      const pendingGpuCpuSyncLayerRef = useRef<string | null>(null);
      const pendingGpuCpuSyncRafRef = useRef<number | null>(null);
      const syncPendingGpuCpuPromiseRef = useRef<Promise<number> | null>(null);
      const isDrawingRef = useRef(false);
      const tilingPreviewStrokeEndOnlyRef = useRef(false);
      const pendingGpuHistoryEntryIdRef = useRef<string | null>(null);
      const pendingMovePreviewRestoreRef = useRef(null);
      const gpuCanvasClearedForCpuRef = useRef(false);
      const requestTilingPreviewRefreshRef = useRef(() => {});
      const gradientPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);

      const syncRuntime = useCanvasGpuSyncRuntime({
        layers: [layer],
        activeLayerId: layer.id,
        gpuDisplayActive: true,
        tilingEnabled: false,
        tilingPreviewEnabled: false,
        gpuTilingPreviewRuntimeSupported: false,
        gpuHistoryEnabled: true,
        needsRenderRef,
        layerRevisionMapRef,
        pendingGpuCpuSyncTilesRef,
        pendingGpuCpuSyncLayerRef,
        pendingGpuCpuSyncRafRef,
        syncPendingGpuCpuPromiseRef,
        isDrawingRef,
        tilingPreviewStrokeEndOnlyRef,
        canvasRef: { current: mainCanvas },
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        gpuCommitCoordinatorRef: { current: null },
        gpuStrokeHistoryStoreRef: { current: null },
        pendingGpuHistoryEntryIdRef,
        pendingMovePreviewRestoreRef,
        activeGpuTransformPreviewRef,
        activeGpuGradientPreviewRef,
        gpuCanvasClearedForCpuRef,
        requestTilingPreviewRefreshRef,
        getGpuRenderScale: () => 1,
        clearPendingGpuHistoryEntry: vi.fn(),
      });

      const gradientRuntime = useCanvasGradientRuntime({
        width: 128,
        height: 128,
        displayScale: 1,
        gpuDisplayActive: true,
        gradientPreviewCanvasRef,
        layerRendererRef: { current: layerRenderer },
        gpuRendererRef: { current: gpuRenderer },
        activeGpuGradientPreviewRef,
        hasPendingGpuCpuSyncTiles: syncRuntime.hasPendingGpuCpuSyncTiles,
        getVisibleGpuRenderableLayers: syncRuntime.getVisibleGpuRenderableLayers,
        resolveGpuTilingPreviewEnabled: () => false,
        tilingPreviewLayout: 'tileXY',
        compositeAndRender: syncRuntime.compositeAndRender,
      });

      return {
        ...syncRuntime,
        ...gradientRuntime,
        activeGpuGradientPreviewRef,
      };
    });

    act(() => {
      result.current.renderGpuGradientPreview({
        layerId: layer.id,
        gradientParams: BASE_GRADIENT_PARAMS,
        dirtyRect: { left: 0, top: 0, right: 128, bottom: 128 },
      });
    });
    expect(result.current.activeGpuGradientPreviewRef.current).not.toBeNull();

    act(() => {
      result.current.markLayerDirty(layer.id);
      result.current.compositeAndRender();
    });

    expect(result.current.activeGpuGradientPreviewRef.current).toBeNull();
    expect(gpuRenderer.renderLayerStackFrame).toHaveBeenCalledTimes(1);
    expect(gpuRenderer.renderLayerStackFrameWithGradientPreview).toHaveBeenCalledTimes(1);
  });
});
