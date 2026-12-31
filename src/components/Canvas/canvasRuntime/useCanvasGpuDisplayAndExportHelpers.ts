import { registerRegionReader } from '@/document/patch';
import { encodeImageDataToPngBytes } from '@/utils/pngEncode';
import { waitForCanvasEdits } from '../layerOperations/canvasEditOrder';
import { useCallback, useEffect, type MutableRefObject, type RefObject } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type {
  GpuBrushCommitMetricsSnapshot,
  GpuBrushCommitReadbackMode,
  GpuCanvasRenderer,
  GpuRenderableLayer,
  GpuStrokeCommitCoordinator,
} from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { logMoveSelectionPerfDiag } from '../moveSelectionPerfDiag';
import type { CompositeRenderOptions } from './shared';
import type { EyedropperSampleSize } from '@/stores/tool';
import { readAverageColorFromContext } from '../colorSampling';
import type { TilingPreviewLayout } from '../tilingPreview';
import { useCanvasTilingPreviewRuntime } from './useCanvasTilingPreviewRuntime';
import { useCanvasGpuViewportSync } from './useCanvasGpuViewportSync';

type TilingPreviewMode = 'normal' | 'force';

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

function rgbToHex({ r, g, b }: RgbColor): string {
  return `#${toHexChannel(r)}${toHexChannel(g)}${toHexChannel(b)}`;
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

interface UseCanvasGpuDisplayAndExportHelpersParams {
  width: number;
  height: number;
  activeLayerId: string | null;
  gpuDisplayActive: boolean;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
  gpuTilingPreviewRuntimeSupported: boolean;
  keepGpuCanvasVisible: boolean;
  setKeepGpuCanvasVisible: Dispatch<SetStateAction<boolean>>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuCommitCoordinatorRef: RefObject<GpuStrokeCommitCoordinator | null>;
  pendingGpuCpuSyncTilesRef: MutableRefObject<Map<string, Set<string>>>;
  prevGpuDisplayActiveRef: MutableRefObject<boolean>;
  prevGpuDisplayLayerIdRef: MutableRefObject<string | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  gpuCanvasRef: RefObject<HTMLCanvasElement | null>;
  tilingPreviewCanvasRef: RefObject<HTMLCanvasElement | null>;
  isDrawingRef: MutableRefObject<boolean>;
  tilingPreviewLoopRafRef: MutableRefObject<number | null>;
  tilingPreviewRefreshRafRef: MutableRefObject<number | null>;
  tilingPreviewLastFrameMsRef: MutableRefObject<number>;
  tilingPreviewOverBudgetStreakRef: MutableRefObject<number>;
  tilingPreviewStrokeEndOnlyRef: MutableRefObject<boolean>;
  tilingPreviewLastDrawingRef: MutableRefObject<boolean>;
  requestTilingPreviewRefreshRef: MutableRefObject<(mode?: TilingPreviewMode) => void>;
  getVisibleGpuRenderableLayers: () => GpuRenderableLayer[];
  resolveGpuTilingPreviewEnabled: (mode?: TilingPreviewMode) => boolean;
  setGpuCommitReadbackMode: (mode: GpuBrushCommitReadbackMode) => boolean;
  syncGpuLayerToCpu: (layerId: string) => Promise<boolean>;
  syncAllPendingGpuLayersToCpu: () => Promise<number>;
  finalizeFloatingSelectionSession?: (reason?: string) => void;
  compositeAndRender: (options?: CompositeRenderOptions) => void;
  tilingPreviewLayout: TilingPreviewLayout;
  containerRef: RefObject<HTMLDivElement | null>;
  gpuAvailable: boolean;
  offsetX: number;
  offsetY: number;
  displayScale: number;
  devicePixelRatio: number;
  spherePreviewEnabled: boolean;
}

export function useCanvasGpuDisplayAndExportHelpers({
  width,
  height,
  activeLayerId,
  gpuDisplayActive,
  tilingEnabled,
  tilingPreviewEnabled,
  gpuTilingPreviewRuntimeSupported,
  keepGpuCanvasVisible,
  setKeepGpuCanvasVisible,
  layerRendererRef,
  gpuRendererRef,
  gpuCommitCoordinatorRef,
  pendingGpuCpuSyncTilesRef,
  prevGpuDisplayActiveRef,
  prevGpuDisplayLayerIdRef,
  canvasRef,
  gpuCanvasRef,
  tilingPreviewCanvasRef,
  isDrawingRef,
  tilingPreviewLoopRafRef,
  tilingPreviewRefreshRafRef,
  tilingPreviewLastFrameMsRef,
  tilingPreviewOverBudgetStreakRef,
  tilingPreviewStrokeEndOnlyRef,
  tilingPreviewLastDrawingRef,
  requestTilingPreviewRefreshRef,
  getVisibleGpuRenderableLayers,
  resolveGpuTilingPreviewEnabled,
  setGpuCommitReadbackMode,
  syncGpuLayerToCpu,
  syncAllPendingGpuLayersToCpu,
  finalizeFloatingSelectionSession,
  compositeAndRender,
  tilingPreviewLayout,
  containerRef,
  gpuAvailable,
  offsetX,
  offsetY,
  displayScale,
  devicePixelRatio,
  spherePreviewEnabled,
}: UseCanvasGpuDisplayAndExportHelpersParams) {
  const viewportMetrics = useCanvasGpuViewportSync({
    containerRef,
    gpuCanvasRef,
    gpuRendererRef,
    gpuAvailable,
    gpuDisplayActive,
    isDrawingRef,
    width,
    height,
    offsetX,
    offsetY,
    displayScale,
    devicePixelRatio,
    spherePreviewEnabled,
    compositeAndRender,
  });
  const getSkysphereGpuPanoramaTexture = useCallback((): GPUTexture | null => {
    return gpuRendererRef.current?.getSkyspherePanoramaTexture() ?? null;
  }, [gpuRendererRef]);
  const finalizeFloatingSelectionForExport = useCallback((): void => {
    if (!floatingEditSessionStore.hasActive()) return;
    logMoveSelectionPerfDiag('flatten-forced', { reason: 'export-readback' });
    finalizeFloatingSelectionSession?.('export-readback');
  }, [finalizeFloatingSelectionSession]);

  const getGpuBrushCommitMetricsSnapshot = useCallback((): GpuBrushCommitMetricsSnapshot | null => {
    return gpuCommitCoordinatorRef.current?.getCommitMetricsSnapshot() ?? null;
  }, [gpuCommitCoordinatorRef]);

  const resetGpuBrushCommitMetrics = useCallback((): boolean => {
    const coordinator = gpuCommitCoordinatorRef.current;
    if (!coordinator) {
      return false;
    }
    coordinator.resetCommitMetrics();
    return true;
  }, [gpuCommitCoordinatorRef]);

  const getGpuLayerStackCacheStats = useCallback(() => {
    return gpuRendererRef.current?.getLayerStackCacheStats() ?? null;
  }, [gpuRendererRef]);

  const getGpuBrushCommitReadbackMode = useCallback((): GpuBrushCommitReadbackMode => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
  }, [gpuCommitCoordinatorRef]);

  const setGpuBrushCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      return setGpuCommitReadbackMode(mode);
    },
    [setGpuCommitReadbackMode]
  );

  const sampleGpuPixelColor = useCallback(
    async (
      canvasX: number,
      canvasY: number,
      sampleSize: EyedropperSampleSize
    ): Promise<string | null> => {
      const prior = waitForCanvasEdits(layerRendererRef);
      if (prior) await prior;
      finalizeFloatingSelectionForExport();
      const gpuRenderer = gpuRendererRef.current;
      if (gpuDisplayActive && gpuRenderer) {
        const x = Math.floor(canvasX);
        const y = Math.floor(canvasY);
        const rgb = await gpuRenderer.samplePixelColor({
          x,
          y,
          sampleSize,
          layers: getVisibleGpuRenderableLayers(),
          activeLayerId,
        });
        if (rgb) return rgbToHex(rgb);
      }

      const renderer = layerRendererRef.current;
      if (!renderer) return null;
      if (pendingGpuCpuSyncTilesRef.current.size > 0) {
        await syncAllPendingGpuLayersToCpu();
      }
      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) return null;
      const compositeCanvas = renderer.composite();
      const ctx = compositeCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      return readAverageColorFromContext({ ctx, x, y, width, height, sampleSize });
    },
    [
      activeLayerId,
      finalizeFloatingSelectionForExport,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuRendererRef,
      height,
      layerRendererRef,
      pendingGpuCpuSyncTilesRef,
      syncAllPendingGpuLayersToCpu,
      width,
    ]
  );

  useEffect(() => {
    const prevActive = prevGpuDisplayActiveRef.current;
    const prevLayerId = prevGpuDisplayLayerIdRef.current;
    if (prevActive && prevLayerId && (!gpuDisplayActive || prevLayerId !== activeLayerId)) {
      if (!gpuDisplayActive) {
        setKeepGpuCanvasVisible(true);
      }
      void (async () => {
        try {
          await waitForCanvasEdits(layerRendererRef);
          const synced = gpuDisplayActive
            ? await syncGpuLayerToCpu(prevLayerId)
            : (await syncAllPendingGpuLayersToCpu()) > 0;
          if (synced && !gpuDisplayActive) {
            compositeAndRender();
          }
          if (!gpuDisplayActive) setKeepGpuCanvasVisible(false);
        } catch (error) {
          console.error('[Canvas] Display transition could not synchronize GPU pixels', error);
          throw error;
        }
      })();
    }
    if (gpuDisplayActive) {
      setKeepGpuCanvasVisible(false);
    }
    prevGpuDisplayActiveRef.current = gpuDisplayActive;
    prevGpuDisplayLayerIdRef.current = activeLayerId;
  }, [
    activeLayerId,
    compositeAndRender,
    gpuDisplayActive,
    prevGpuDisplayActiveRef,
    prevGpuDisplayLayerIdRef,
    setKeepGpuCanvasVisible,
    syncGpuLayerToCpu,
    syncAllPendingGpuLayersToCpu,
    layerRendererRef,
  ]);

  const showGpuCanvas = gpuDisplayActive || keepGpuCanvasVisible;
  const tilingPreviewActive = tilingEnabled && tilingPreviewEnabled;
  const gpuTilingPreviewDisplayActive =
    gpuDisplayActive && tilingPreviewActive && gpuTilingPreviewRuntimeSupported;

  useCanvasTilingPreviewRuntime({
    tilingPreviewActive,
    gpuDisplayActive,
    width,
    height,
    canvasRef,
    tilingPreviewCanvasRef,
    isDrawingRef,
    tilingPreviewLoopRafRef,
    tilingPreviewRefreshRafRef,
    tilingPreviewLastFrameMsRef,
    tilingPreviewOverBudgetStreakRef,
    tilingPreviewStrokeEndOnlyRef,
    tilingPreviewLastDrawingRef,
    requestTilingPreviewRefreshRef,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
    tilingPreviewLayout,
  });

  useEffect(
    () =>
      registerRegionReader(async (layerId, region, composite, checkpoint) => {
        const renderer = layerRendererRef.current;
        if (!renderer) throw Error('NO_RENDERER');
        await waitForCanvasEdits(layerRendererRef);
        if (renderer !== layerRendererRef.current) throw Error('STALE_SNAPSHOT');
        const gpu = gpuRendererRef.current;
        if (gpuDisplayActive && !gpu) throw Error('DEVICE_LOST');
        checkpoint?.();
        let image: ImageData | null | undefined;
        if (gpuDisplayActive && gpu) {
          image = composite
            ? await gpu.readbackFlattenedExport({
                region,
                layers: getVisibleGpuRenderableLayers(),
                checkpoint,
              })
            : await gpu.readbackLayerExport({ layerId, region });
        } else if (composite) {
          if (!renderer.hasAllocatedCompositeCanvas()) throw Error('COMPOSITE_UNAVAILABLE');
          image = renderer
            .composite(undefined, region)
            .getContext('2d')
            ?.getImageData(region.x, region.y, region.width, region.height);
        } else image = renderer.getLayerImageData(layerId, region);
        checkpoint?.();
        if (!image || image.width !== region.width || image.height !== region.height)
          throw Error('INVALID_REGION');
        const bytes = await encodeImageDataToPngBytes(image);
        if (!bytes) throw Error('ENCODE_FAILED');
        return bytes;
      }),
    [layerRendererRef, gpuDisplayActive, gpuRendererRef, getVisibleGpuRenderableLayers]
  );

  const exportGpuLayerImageData = useCallback(
    async (layerId: string, purpose?: 'recovery'): Promise<ImageData | null> => {
      if (purpose !== 'recovery') finalizeFloatingSelectionForExport();
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer || !gpuDisplayActive) return null;
      return gpuRenderer.readbackLayerExport({
        layerId,
        chunkSize: 2048,
      });
    },
    [finalizeFloatingSelectionForExport, gpuDisplayActive, gpuRendererRef]
  );

  const exportGpuFlattenedImageData = useCallback(async (): Promise<ImageData | null> => {
    finalizeFloatingSelectionForExport();
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer || !gpuDisplayActive) return null;
    return gpuRenderer.readbackFlattenedExport({
      layers: getVisibleGpuRenderableLayers(),
      chunkSize: 2048,
    });
  }, [
    finalizeFloatingSelectionForExport,
    getVisibleGpuRenderableLayers,
    gpuDisplayActive,
    gpuRendererRef,
  ]);

  return {
    getGpuBrushCommitMetricsSnapshot,
    resetGpuBrushCommitMetrics,
    getGpuLayerStackCacheStats,
    getGpuBrushCommitReadbackMode,
    setGpuBrushCommitReadbackMode,
    sampleGpuPixelColor,
    showGpuCanvas,
    tilingPreviewActive,
    gpuTilingPreviewDisplayActive,
    viewportWidth: viewportMetrics.viewportWidth,
    viewportHeight: viewportMetrics.viewportHeight,
    getSkysphereGpuPanoramaTexture,
    exportGpuLayerImageData,
    exportGpuFlattenedImageData,
  };
}
