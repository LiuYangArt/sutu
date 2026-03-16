import type { PingPongBuffer } from '@/gpu/resources/PingPongBuffer';
import type { ComputeBrushPipeline } from '@/gpu/pipeline/ComputeBrushPipeline';
import type { ComputeTextureBrushPipeline } from '@/gpu/pipeline/ComputeTextureBrushPipeline';
import type { ComputeWetEdgePipeline } from '@/gpu/pipeline/ComputeWetEdgePipeline';
import type { ComputeDualMaskPipeline } from '@/gpu/pipeline/ComputeDualMaskPipeline';
import type { ComputeDualTextureMaskPipeline } from '@/gpu/pipeline/ComputeDualTextureMaskPipeline';
import type { ComputeDualBlendPipeline } from '@/gpu/pipeline/ComputeDualBlendPipeline';

export function updateStrokeAccumulatorPipelineCanvasSizes(args: {
  pingPongBuffer: PingPongBuffer;
  dualMaskBuffer: PingPongBuffer;
  computeBrushPipeline: ComputeBrushPipeline;
  computeTextureBrushPipeline: ComputeTextureBrushPipeline;
  wetEdgePipeline: ComputeWetEdgePipeline;
  computeDualMaskPipeline: ComputeDualMaskPipeline;
  computeDualTextureMaskPipeline: ComputeDualTextureMaskPipeline;
  computeDualBlendPipeline: ComputeDualBlendPipeline;
}): void {
  args.computeBrushPipeline.updateCanvasSize(
    args.pingPongBuffer.textureWidth,
    args.pingPongBuffer.textureHeight
  );
  args.computeTextureBrushPipeline.updateCanvasSize(
    args.pingPongBuffer.textureWidth,
    args.pingPongBuffer.textureHeight
  );
  args.wetEdgePipeline.updateCanvasSize(
    args.pingPongBuffer.textureWidth,
    args.pingPongBuffer.textureHeight
  );
  args.computeDualMaskPipeline.updateCanvasSize(
    args.dualMaskBuffer.textureWidth,
    args.dualMaskBuffer.textureHeight
  );
  args.computeDualTextureMaskPipeline.updateCanvasSize(
    args.dualMaskBuffer.textureWidth,
    args.dualMaskBuffer.textureHeight
  );
  args.computeDualBlendPipeline.updateCanvasSize(
    args.pingPongBuffer.textureWidth,
    args.pingPongBuffer.textureHeight
  );
}
