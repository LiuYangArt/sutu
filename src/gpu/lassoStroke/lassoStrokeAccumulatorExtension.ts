import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { Rect } from '@/utils/strokeBuffer';
import type { LassoStrokePoint, LassoTessellationResult } from './lassoTessellation';
import {
  LassoTextureStrokePipeline,
  type LassoTextureRenderSettings,
} from './LassoTextureStrokePipeline';
import { renderLassoTextureToAccumulator } from './renderLassoTextureToAccumulator';

interface LassoAccumulatorHost {
  pingPongBuffer: { format: GPUTextureFormat; source: GPUTexture };
  active: boolean;
  width: number;
  height: number;
  beginStroke: () => void;
  expandDirtyRectForRect: (rect: Rect) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export class LassoStrokeAccumulatorExtension {
  private readonly pipeline: LassoTextureStrokePipeline;

  constructor(
    device: GPUDevice,
    private readonly host: LassoAccumulatorHost
  ) {
    this.pipeline = new LassoTextureStrokePipeline(device, host.pingPongBuffer.format);
  }

  render(
    points: readonly LassoStrokePoint[],
    settings: LassoTextureRenderSettings
  ): LassoTessellationResult {
    return renderLassoTextureToAccumulator(this.host, this.pipeline, points, settings);
  }

  async prewarm(texture: ToolTextureDefinition): Promise<void> {
    await this.pipeline.prewarm(texture);
  }

  destroy(): void {
    this.pipeline.destroy();
  }
}

export function createLassoStrokeAccumulatorExtension(
  device: GPUDevice,
  hostInput: unknown
): LassoStrokeAccumulatorExtension {
  return new LassoStrokeAccumulatorExtension(device, hostInput as LassoAccumulatorHost);
}
