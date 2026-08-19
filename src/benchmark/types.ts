export interface LatencyMeasurement {
  inputTimestamp: number; // PointerEvent.timeStamp (same origin clock)
  queueEnterTime?: number; // Q3: Time when point entered the input queue
  cpuEncodeStart: number; // CPU encoding start time
  cpuEncodeEnd: number; // CPU encoding end time
  gpuCompleteTimestamp?: number; // GPU actual completion time (only for sampled points)
  pointIndex: number;
}

export interface FrameStats {
  fps: number;
  avgFrameTime: number;
  minFrameTime: number;
  maxFrameTime: number;
  frameTimeStdDev: number;
  p99FrameTime: number;
  droppedFrames: number; // Number of frames with time > 33ms
  consecutiveDrops: number; // Longest streak of dropped frames
}

export interface LagometerStats {
  avgLagDistance: number; // Average lag distance (pixels)
  maxLagDistance: number; // Peak lag distance
  lagExceedCount: number; // Number of times threshold was exceeded
  lagExceedThreshold: number; // Threshold (brush radius + N pixels)
  // Normalized metrics
  lagAsScreenPercent: number; // Max lag as percentage of screen width
  lagAsBrushRadii: number; // Max lag as multiple of brush radius
}

export interface LatencyProfilerStats {
  avgInputLatency: number;
  avgQueueWaitTime: number; // Q3: Average time waiting in input queue
  avgCpuEncodeTime: number;
  avgGpuExecuteTime: number; // Only based on sampled points
  avgTotalRenderLatency: number;
  maxRenderLatency: number;
  p99RenderLatency: number;
  // Q3: Detailed segment breakdown for bottleneck identification
  segments: {
    inputToQueue: number; // Event handler to queue entry
    queueWait: number; // Time in queue before processing
    cpuEncode: number; // CPU processing time
    gpuExecute: number; // GPU execution time (sampled)
  };
}

declare global {
  interface Window {
    __benchmark?: {
      latencyProfiler: {
        getStats: () => LatencyProfilerStats;
        reset: () => void;
      };
      fpsCounter: {
        getStats: () => FrameStats;
      };
      lagometer: {
        getStats: () => LagometerStats;
        reset: () => void;
      };
      getQueueDepth?: () => number; // Queue depth monitoring
      supportsPointerRawUpdate?: boolean; // Q1: pointerrawupdate support status
      resetForScenario?: () => void;
    };
  }
}
