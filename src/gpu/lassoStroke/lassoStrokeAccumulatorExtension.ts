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
  private pipeline: LassoTextureStrokePipeline | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly host: LassoAccumulatorHost
  ) {}

  private getPipeline(): LassoTextureStrokePipeline {
    this.pipeline ??= new LassoTextureStrokePipeline(this.device, this.host.pingPongBuffer.format);
    return this.pipeline;
  }

  render(
    points: readonly LassoStrokePoint[],
    settings: LassoTextureRenderSettings
  ): LassoTessellationResult {
    return renderLassoTextureToAccumulator(this.host, this.getPipeline(), points, settings);
  }

  async prewarm(texture: ToolTextureDefinition): Promise<void> {
    await this.getPipeline().prewarm(texture);
  }

  destroy(): void {
    this.pipeline?.destroy();
    this.pipeline = null;
  }
}

export function createLassoStrokeAccumulatorExtension(
  device: GPUDevice,
  hostInput: unknown
): LassoStrokeAccumulatorExtension {
  return new LassoStrokeAccumulatorExtension(device, hostInput as LassoAccumulatorHost);
}
