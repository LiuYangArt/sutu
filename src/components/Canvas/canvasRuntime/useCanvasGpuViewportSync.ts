import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  GPUContext,
  computeViewportPhysicalSize,
  type GpuCanvasRenderer,
  type ViewportTransformParams,
} from '@/gpu';
import { computeVisibleDocRect } from '@/gpu/layers/gpuTileCompositeCache';
import type { CompositeRenderOptions } from './shared';

interface UseCanvasGpuViewportSyncParams {
  containerRef: RefObject<HTMLDivElement | null>;
  gpuCanvasRef: RefObject<HTMLCanvasElement | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuAvailable: boolean;
  gpuDisplayActive: boolean;
  isDrawingRef: MutableRefObject<boolean>;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  displayScale: number;
  devicePixelRatio: number;
  spherePreviewEnabled: boolean;
  compositeAndRender: (options?: CompositeRenderOptions) => void;
}

export interface CanvasGpuViewportMetrics {
  viewportWidth: number;
  viewportHeight: number;
  physicalWidth: number;
  physicalHeight: number;
}

/**
 * Synchronizes the WebGPU Swapchain physical dimensions (container CSS size * DPR),
 * viewport projection transform, visible-tile culling rect, and 3D skysphere
 * offscreen panorama mode to GpuCanvasRenderer with zero-lag synchronous redraws.
 */
export function useCanvasGpuViewportSync({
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
}: UseCanvasGpuViewportSyncParams): CanvasGpuViewportMetrics {
  const containerSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const [viewportMetrics, setViewportMetrics] = useState<CanvasGpuViewportMetrics>({
    viewportWidth: 1,
    viewportHeight: 1,
    physicalWidth: 1,
    physicalHeight: 1,
  });

  const latestStateRef = useRef({
    gpuDisplayActive,
    width,
    height,
    offsetX,
    offsetY,
    displayScale,
    devicePixelRatio,
    spherePreviewEnabled,
    compositeAndRender,
  });
  latestStateRef.current = {
    gpuDisplayActive,
    width,
    height,
    offsetX,
    offsetY,
    displayScale,
    devicePixelRatio,
    spherePreviewEnabled,
    compositeAndRender,
  };

  const syncViewportToGpu = useCallback(
    (allowRedraw: boolean): void => {
      const state = latestStateRef.current;
      const container = containerRef.current;
      let cw = containerSizeRef.current.width;
      let ch = containerSizeRef.current.height;
      if ((cw <= 0 || ch <= 0) && container) {
        const rect = container.getBoundingClientRect();
        cw = rect.width;
        ch = rect.height;
        containerSizeRef.current = { width: cw, height: ch };
      }

      const safeW = cw > 0 ? cw : 1;
      const safeH = ch > 0 ? ch : 1;
      const maxDim = GPUContext.getInstance().limits?.maxTextureDimension2D ?? null;
      const physical = computeViewportPhysicalSize(safeW, safeH, state.devicePixelRatio, maxDim);

      const gpuCanvas = gpuCanvasRef.current;
      if (gpuCanvas) {
        gpuCanvas.dataset.presentationMode = 'viewport';
        gpuCanvas.dataset.viewportOffsetX = String(state.offsetX);
        gpuCanvas.dataset.viewportOffsetY = String(state.offsetY);
        gpuCanvas.dataset.viewportScale = String(state.displayScale);
        gpuCanvas.dataset.viewportDpr = String(state.devicePixelRatio);
        gpuCanvas.dataset.viewportWidth = String(safeW);
        gpuCanvas.dataset.viewportHeight = String(safeH);
      }

      setViewportMetrics((prev) => {
        if (
          prev.viewportWidth === safeW &&
          prev.viewportHeight === safeH &&
          prev.physicalWidth === physical.width &&
          prev.physicalHeight === physical.height
        ) {
          return prev;
        }
        return {
          viewportWidth: safeW,
          viewportHeight: safeH,
          physicalWidth: physical.width,
          physicalHeight: physical.height,
        };
      });

      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) {
        if (gpuCanvas) {
          if (gpuCanvas.width !== physical.width) gpuCanvas.width = physical.width;
          if (gpuCanvas.height !== physical.height) gpuCanvas.height = physical.height;
        }
        return;
      }

      const prevPres = gpuRenderer.getPresentationSize();
      const sizeChanged = prevPres.width !== physical.width || prevPres.height !== physical.height;
      gpuRenderer.setPresentationSize(physical.width, physical.height);

      const nextTransform: ViewportTransformParams = {
        offsetX: state.offsetX,
        offsetY: state.offsetY,
        displayScale: state.displayScale,
        dpr: state.devicePixelRatio,
        viewportWidth: safeW,
        viewportHeight: safeH,
      };
      const transformChanged = gpuRenderer.setViewportTransform(nextTransform);
      const sphereModeChanged = gpuRenderer.setSkyspherePanoramaEnabled(state.spherePreviewEnabled);

      const nextVisibleRect = state.spherePreviewEnabled
        ? null
        : computeVisibleDocRect({
            offsetX: state.offsetX,
            offsetY: state.offsetY,
            displayScale: state.displayScale,
            containerWidth: safeW,
            containerHeight: safeH,
            docWidth: state.width,
            docHeight: state.height,
          });
      const tileSetChanged = gpuRenderer.setVisibleDocRect(nextVisibleRect);

      if (
        !allowRedraw ||
        !state.gpuDisplayActive ||
        isDrawingRef.current ||
        (!sizeChanged && !transformChanged && !tileSetChanged && !sphereModeChanged)
      ) {
        return;
      }

      state.compositeAndRender({ skipTilingPreviewRefresh: true });
    },
    [containerRef, gpuCanvasRef, gpuRendererRef, isDrawingRef]
  );

  // Synchronous pre-paint sync so WebGPU viewport frames stay lockstep with DOM overlays
  // (checkerboard, selection marching ants, transform handles, tiling center frame).
  useLayoutEffect(() => {
    syncViewportToGpu(true);
  }, [
    syncViewportToGpu,
    gpuDisplayActive,
    width,
    height,
    offsetX,
    offsetY,
    displayScale,
    devicePixelRatio,
    spherePreviewEnabled,
  ]);

  // Post-effect sync ensures a freshly constructed GpuCanvasRenderer (created in
  // useCanvasGpuHistoryBridge's useEffect) immediately receives viewport transform & size.
  useEffect(() => {
    syncViewportToGpu(true);
  }, [syncViewportToGpu, gpuAvailable, gpuDisplayActive]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const updateSize = (w: number, h: number): void => {
      if (w <= 0 || h <= 0) return;
      if (
        Math.abs(w - containerSizeRef.current.width) < 1e-4 &&
        Math.abs(h - containerSizeRef.current.height) < 1e-4
      ) {
        return;
      }
      containerSizeRef.current = { width: w, height: h };
      syncViewportToGpu(true);
    };

    const rect = container.getBoundingClientRect();
    updateSize(rect.width, rect.height);

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [containerRef, syncViewportToGpu]);

  return viewportMetrics;
}
