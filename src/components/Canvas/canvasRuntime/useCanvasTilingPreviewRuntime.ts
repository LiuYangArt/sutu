import { useCallback, useEffect, type MutableRefObject, type RefObject } from 'react';
import {
  drawTilingPreviewFrame,
  resizeTilingPreviewCanvas,
  type TilingPreviewLayout,
} from '../tilingPreview';
import {
  TILING_PREVIEW_ACTIVE_INTERVAL_MS,
  TILING_PREVIEW_FRAME_BUDGET_MS,
  TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT,
  type CompositeRenderOptions,
} from './shared';

type TilingPreviewMode = 'normal' | 'force';

interface UseCanvasTilingPreviewRuntimeParams {
  tilingPreviewActive: boolean;
  gpuDisplayActive: boolean;
  width: number;
  height: number;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  tilingPreviewCanvasRef: RefObject<HTMLCanvasElement | null>;
  isDrawingRef: MutableRefObject<boolean>;
  tilingPreviewLoopRafRef: MutableRefObject<number | null>;
  tilingPreviewRefreshRafRef: MutableRefObject<number | null>;
  tilingPreviewLastFrameMsRef: MutableRefObject<number>;
  tilingPreviewOverBudgetStreakRef: MutableRefObject<number>;
  tilingPreviewStrokeEndOnlyRef: MutableRefObject<boolean>;
  tilingPreviewLastDrawingRef: MutableRefObject<boolean>;
  requestTilingPreviewRefreshRef: MutableRefObject<(mode?: TilingPreviewMode) => void>;
  resolveGpuTilingPreviewEnabled: (mode?: TilingPreviewMode) => boolean;
  compositeAndRender: (options?: CompositeRenderOptions) => void;
  tilingPreviewLayout: TilingPreviewLayout;
}

export function useCanvasTilingPreviewRuntime({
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
}: UseCanvasTilingPreviewRuntimeParams): void {
  const clearTilingPreviewCanvas = useCallback((): void => {
    const previewCanvas = tilingPreviewCanvasRef.current;
    if (!previewCanvas) return;
    const ctx = previewCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  }, [tilingPreviewCanvasRef]);

  const drawTilingPreview = useCallback(
    (mode: TilingPreviewMode): boolean => {
      if (!tilingPreviewActive) {
        clearTilingPreviewCanvas();
        return false;
      }
      const drawing = isDrawingRef.current;
      if (gpuDisplayActive) {
        // During active stroke, GPU preview is produced by renderGpuFrame(showScratch=true).
        // Avoid forcing a non-scratch composite frame here, which can hide in-flight stroke preview.
        if (drawing && mode !== 'force') {
          return false;
        }
        const shouldRenderGpuPreview = resolveGpuTilingPreviewEnabled(mode);
        if (!shouldRenderGpuPreview) {
          return false;
        }
        const startMs = performance.now();
        compositeAndRender({
          tilingPreviewMode: mode,
          skipTilingPreviewRefresh: true,
        });
        const elapsedMs = performance.now() - startMs;
        if (mode === 'normal' && drawing) {
          if (elapsedMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
            tilingPreviewOverBudgetStreakRef.current += 1;
          } else {
            tilingPreviewOverBudgetStreakRef.current = 0;
          }
          if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
            tilingPreviewStrokeEndOnlyRef.current = true;
          }
        } else if (!drawing) {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        return true;
      }
      const previewCanvas = tilingPreviewCanvasRef.current;
      if (!previewCanvas) return false;
      const sourceCanvas = canvasRef.current;
      if (!sourceCanvas || width <= 0 || height <= 0) {
        clearTilingPreviewCanvas();
        return false;
      }
      const ctx = previewCanvas.getContext('2d');
      if (!ctx) return false;
      resizeTilingPreviewCanvas(previewCanvas, width, height, tilingPreviewLayout);
      const startMs = performance.now();
      drawTilingPreviewFrame({
        ctx,
        source: sourceCanvas,
        width,
        height,
        layout: tilingPreviewLayout,
      });
      const elapsedMs = performance.now() - startMs;
      if (mode === 'normal' && drawing) {
        if (elapsedMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
          tilingPreviewOverBudgetStreakRef.current += 1;
        } else {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
          tilingPreviewStrokeEndOnlyRef.current = true;
        }
      } else if (!drawing) {
        tilingPreviewOverBudgetStreakRef.current = 0;
      }
      return true;
    },
    [
      canvasRef,
      clearTilingPreviewCanvas,
      compositeAndRender,
      gpuDisplayActive,
      height,
      isDrawingRef,
      resolveGpuTilingPreviewEnabled,
      tilingPreviewActive,
      tilingPreviewCanvasRef,
      tilingPreviewLayout,
      tilingPreviewOverBudgetStreakRef,
      tilingPreviewStrokeEndOnlyRef,
      width,
    ]
  );

  const requestTilingPreviewRefresh = useCallback(
    (mode: TilingPreviewMode = 'normal'): void => {
      if (!tilingPreviewActive) {
        clearTilingPreviewCanvas();
        return;
      }
      if (mode === 'force') {
        drawTilingPreview('force');
        return;
      }
      if (tilingPreviewRefreshRafRef.current !== null) {
        return;
      }
      tilingPreviewRefreshRafRef.current = requestAnimationFrame(() => {
        tilingPreviewRefreshRafRef.current = null;
        drawTilingPreview('normal');
      });
    },
    [clearTilingPreviewCanvas, drawTilingPreview, tilingPreviewActive, tilingPreviewRefreshRafRef]
  );

  useEffect(() => {
    requestTilingPreviewRefreshRef.current = requestTilingPreviewRefresh;
  }, [requestTilingPreviewRefresh, requestTilingPreviewRefreshRef]);

  useEffect(() => {
    if (gpuDisplayActive) {
      requestTilingPreviewRefresh('force');
    }
  }, [gpuDisplayActive, requestTilingPreviewRefresh, tilingPreviewLayout, tilingPreviewActive]);

  const cancelTilingPreviewRafs = useCallback(() => {
    if (tilingPreviewLoopRafRef.current !== null) {
      cancelAnimationFrame(tilingPreviewLoopRafRef.current);
      tilingPreviewLoopRafRef.current = null;
    }
    if (tilingPreviewRefreshRafRef.current !== null) {
      cancelAnimationFrame(tilingPreviewRefreshRafRef.current);
      tilingPreviewRefreshRafRef.current = null;
    }
  }, [tilingPreviewLoopRafRef, tilingPreviewRefreshRafRef]);

  const resetTilingPreviewRuntimeState = useCallback(() => {
    tilingPreviewStrokeEndOnlyRef.current = false;
    tilingPreviewOverBudgetStreakRef.current = 0;
    tilingPreviewLastDrawingRef.current = false;
    tilingPreviewLastFrameMsRef.current = 0;
  }, [
    tilingPreviewLastDrawingRef,
    tilingPreviewLastFrameMsRef,
    tilingPreviewOverBudgetStreakRef,
    tilingPreviewStrokeEndOnlyRef,
  ]);

  useEffect(() => {
    if (!tilingPreviewActive) {
      resetTilingPreviewRuntimeState();
      cancelTilingPreviewRafs();
      clearTilingPreviewCanvas();
      return;
    }
    requestTilingPreviewRefresh('force');
    const loop = (now: number) => {
      const drawing = isDrawingRef.current;
      if (drawing) {
        if (!tilingPreviewStrokeEndOnlyRef.current) {
          const lastFrameMs = tilingPreviewLastFrameMsRef.current;
          if (lastFrameMs === 0 || now - lastFrameMs >= TILING_PREVIEW_ACTIVE_INTERVAL_MS) {
            tilingPreviewLastFrameMsRef.current = now;
            drawTilingPreview('normal');
          }
        }
      } else {
        if (tilingPreviewLastDrawingRef.current) {
          resetTilingPreviewRuntimeState();
          drawTilingPreview('force');
        }
      }
      tilingPreviewLastDrawingRef.current = drawing;
      tilingPreviewLoopRafRef.current = requestAnimationFrame(loop);
    };
    tilingPreviewLoopRafRef.current = requestAnimationFrame(loop);
    return () => {
      cancelTilingPreviewRafs();
    };
  }, [
    cancelTilingPreviewRafs,
    clearTilingPreviewCanvas,
    drawTilingPreview,
    isDrawingRef,
    requestTilingPreviewRefresh,
    resetTilingPreviewRuntimeState,
    tilingPreviewActive,
    tilingPreviewLastDrawingRef,
    tilingPreviewLastFrameMsRef,
    tilingPreviewLoopRafRef,
    tilingPreviewStrokeEndOnlyRef,
  ]);
}
