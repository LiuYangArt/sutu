import type { GpuRenderableLayer } from '../types';

function serializeLayersSignature(
  layers: readonly GpuRenderableLayer[],
  getContentGeneration: (layerId: string) => number,
  options?: { omitContentGenerationForLayerId?: string | null }
): string {
  const omitId = options?.omitContentGenerationForLayerId ?? null;
  return layers
    .map((layer) => {
      const generation = omitId === layer.id ? '*' : String(getContentGeneration(layer.id));
      return `${layer.id}:${layer.visible ? 1 : 0}:${layer.revision}:${generation}:${layer.opacity}:${layer.blendMode}`;
    })
    .join('|');
}

export function buildBelowCacheSignature(args: {
  activeLayerId: string | null;
  belowLayers: GpuRenderableLayer[];
  getContentGeneration: (layerId: string) => number;
}): string {
  const { activeLayerId, belowLayers, getContentGeneration } = args;
  const below = belowLayers
    .map(
      (layer) =>
        `${layer.id}:${layer.revision}:${getContentGeneration(layer.id)}:${layer.opacity}:${layer.blendMode}`
    )
    .join('|');
  return `${activeLayerId ?? 'none'}|${below}`;
}

export function buildAboveCacheSignature(args: {
  activeLayerId: string | null;
  aboveLayers: GpuRenderableLayer[];
  getContentGeneration: (layerId: string) => number;
}): string {
  const { activeLayerId, aboveLayers, getContentGeneration } = args;
  const above = serializeLayersSignature(aboveLayers, getContentGeneration);
  return `${activeLayerId ?? 'none'}|${above}`;
}

export function buildComposedStackSignature(args: {
  activeLayerId: string | null;
  visibleLayers: GpuRenderableLayer[];
  getContentGeneration: (layerId: string) => number;
}): string {
  const { activeLayerId, visibleLayers, getContentGeneration } = args;
  const stack = serializeLayersSignature(visibleLayers, getContentGeneration, {
    omitContentGenerationForLayerId: activeLayerId,
  });
  return `${activeLayerId ?? 'none'}|${stack}`;
}
