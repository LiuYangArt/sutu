import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { GPUContext, GPUStrokeAccumulator, reportGPUFallback, shouldUseGPU } from '@/gpu';
import { useToolStore } from '@/stores/tool';

interface InitializeBrushRendererGpuParams {
  width: number;
  height: number;
  gpuBufferRef: { current: GPUStrokeAccumulator | null };
  setGpuAvailable: (available: boolean) => void;
  benchmarkProfiler?: LatencyProfiler;
}

export function initializeBrushRendererGpu({
  width,
  height,
  gpuBufferRef,
  setGpuAvailable,
  benchmarkProfiler,
}: InitializeBrushRendererGpuParams): () => void {
  if (!shouldUseGPU()) {
    reportGPUFallback('WebGPU not available or disabled');
    return () => {};
  }

  let cancelled = false;
  let pendingGpuBuffer: GPUStrokeAccumulator | null = null;

  const destroyPendingGpuBuffer = (): void => {
    if (!pendingGpuBuffer) {
      return;
    }
    pendingGpuBuffer.destroy();
    if (gpuBufferRef.current === pendingGpuBuffer) {
      gpuBufferRef.current = null;
    }
    pendingGpuBuffer = null;
  };

  const initGpuAsync = async () => {
    try {
      const ctx = GPUContext.getInstance();
      const supported = await ctx.initialize();
      if (cancelled) {
        return;
      }
      if (supported && ctx.device) {
        pendingGpuBuffer = new GPUStrokeAccumulator(ctx.device, width, height);
        const toolState = useToolStore.getState();
        if (toolState.dualBrushEnabled) {
          await pendingGpuBuffer.prewarmDualStroke(toolState.dualBrush);
        }
        if (cancelled) {
          destroyPendingGpuBuffer();
          return;
        }
        gpuBufferRef.current = pendingGpuBuffer;
        pendingGpuBuffer = null;
        setGpuAvailable(true);
        benchmarkProfiler?.setDevice(ctx.device);
      } else {
        reportGPUFallback('WebGPU initialization failed');
      }
    } catch (error) {
      destroyPendingGpuBuffer();
      if (cancelled) {
        return;
      }
      console.error('[useBrushRenderer] GPU init error:', error);
      reportGPUFallback('WebGPU initialization threw error');
    }
  };

  void initGpuAsync();

  return () => {
    cancelled = true;
    gpuBufferRef.current?.destroy();
    gpuBufferRef.current = null;
  };
}
