import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { LassoStrokePoint, LassoTessellationResult } from './lassoTessellation';
import type { LassoTextureRenderSettings } from './LassoTextureStrokePipeline';
import { LassoStrokeAccumulatorExtension } from './lassoStrokeAccumulatorExtension';

export interface LassoStrokeAccumulatorOwner {
  lassoStroke: LassoStrokeAccumulatorExtension;
}

export function renderAccumulatorLassoTexture(
  owner: LassoStrokeAccumulatorOwner,
  points: readonly LassoStrokePoint[],
  settings: LassoTextureRenderSettings
): LassoTessellationResult {
  return owner.lassoStroke.render(points, settings);
}

export async function prewarmAccumulatorLassoTexture(
  owner: LassoStrokeAccumulatorOwner,
  texture: ToolTextureDefinition
): Promise<void> {
  await owner.lassoStroke.prewarm(texture);
}
