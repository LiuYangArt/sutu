import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import { FanBrushPipeline } from './FanBrushPipeline';
import type { FanBrushPoint, FanBrushRenderSettings } from './fanBrushGeometry';
import { renderFanBrushToAccumulator } from './renderFanBrushToAccumulator';

export class FanBrushAccumulatorExtension {
  private readonly pipeline: FanBrushPipeline;

  constructor(
    device: GPUDevice,
    format: GPUTextureFormat,
    private readonly host: unknown
  ) {
    this.pipeline = new FanBrushPipeline(device, format);
  }

  render(points: readonly FanBrushPoint[], settings: FanBrushRenderSettings): void {
    renderFanBrushToAccumulator(this.host, this.pipeline, points, settings);
  }

  async prewarm(texture: FanBrushTextureDefinition): Promise<void> {
    await this.pipeline.prewarm(texture);
  }

  destroy(): void {
    this.pipeline.destroy();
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
