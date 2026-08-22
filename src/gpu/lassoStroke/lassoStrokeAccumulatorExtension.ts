import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { Rect } from '@/utils/strokeBuffer';
import type { LassoStrokePoint, LassoTessellationResult } from './lassoTessellation';
import { LassoTextureClipPipeline } from './LassoTextureClipPipeline';
import {
  LassoTextureStrokePipeline,
  type LassoTextureRenderSettings,
} from './LassoTextureStrokePipeline';
import { renderLassoTextureToAccumulator } from './renderLassoTextureToAccumulator';

interface LassoAccumulatorHost {
  pingPongBuffer: {
    format: GPUTextureFormat;
    source: GPUTexture;
    textureWidth: number;
    textureHeight: number;
  };
  active: boolean;
  width: number;
  height: number;
  beginStroke: () => void;
  expandDirtyRectForRect: (rect: Rect) => void;
  requestPreviewUpdate: (rect: Rect | null) => void;
}

export class LassoStrokeAccumulatorExtension {
  private pipeline: LassoTextureStrokePipeline | null = null;
  private clipPipeline: LassoTextureClipPipeline | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly host: LassoAccumulatorHost
  ) {}

  private getPipeline(): LassoTextureStrokePipeline {
    this.pipeline ??= new LassoTextureStrokePipeline(this.device, this.host.pingPongBuffer.format);
    return this.pipeline;
  }

  private getClipPipeline(): LassoTextureClipPipeline {
    this.clipPipeline ??= new LassoTextureClipPipeline(
      this.device,
      this.host.pingPongBuffer.format
    );
    return this.clipPipeline;
  }

  render(
    points: readonly LassoStrokePoint[],
    settings: LassoTextureRenderSettings
  ): LassoTessellationResult {
    return renderLassoTextureToAccumulator(
      this.host,
      this.getPipeline(),
      points,
      settings,
      settings.constrainToLasso ? this.getClipPipeline() : null
    );
  }

  getPresentableTexture(): GPUTexture | null {
    return this.clipPipeline?.getPresentableTexture() ?? null;
  }

  resetSession(): void {
    this.clipPipeline?.resetSession();
  }

  resize(): void {
    this.clipPipeline?.resize();
  }

  async prewarm(texture: ToolTextureDefinition): Promise<void> {
    await this.getPipeline().prewarm(texture);
  }

  destroy(): void {
    this.pipeline?.destroy();
    this.clipPipeline?.destroy();
    this.pipeline = null;
    this.clipPipeline = null;
  }
}

export function createLassoStrokeAccumulatorExtension(
  device: GPUDevice,
  hostInput: unknown
): LassoStrokeAccumulatorExtension {
  return new LassoStrokeAccumulatorExtension(device, hostInput as LassoAccumulatorHost);
}
