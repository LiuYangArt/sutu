import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import { FanBrushPipeline } from './FanBrushPipeline';
import type { FanBrushPoint, FanBrushRenderSettings } from './fanBrushGeometry';
import { renderFanBrushToAccumulator } from './renderFanBrushToAccumulator';

export class FanBrushAccumulatorExtension {
  private pipeline: FanBrushPipeline | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    private readonly host: unknown
  ) {}

  private getPipeline(): FanBrushPipeline {
    this.pipeline ??= new FanBrushPipeline(this.device, this.format);
    return this.pipeline;
  }

  render(points: readonly FanBrushPoint[], settings: FanBrushRenderSettings): void {
    renderFanBrushToAccumulator(this.host, this.getPipeline(), points, settings);
  }

  async prewarm(texture: FanBrushTextureDefinition): Promise<void> {
    await this.getPipeline().prewarm(texture);
  }

  destroy(): void {
    this.pipeline?.destroy();
    this.pipeline = null;
  }
}

export interface FanBrushAccumulatorOwner {
  fanBrush: FanBrushAccumulatorExtension;
}

export function renderAccumulatorFanBrush(
  owner: FanBrushAccumulatorOwner,
  points: readonly FanBrushPoint[],
  settings: FanBrushRenderSettings
): void {
  owner.fanBrush.render(points, settings);
}

export async function prewarmAccumulatorFanBrush(
  owner: FanBrushAccumulatorOwner,
  texture: FanBrushTextureDefinition
): Promise<void> {
  await owner.fanBrush.prewarm(texture);
}
