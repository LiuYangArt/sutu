import type { GpuTransformRenderParams } from '@/gpu';
import type { TransformBounds } from '@/types/transform';
import { buildTranslationGpuTransformParams } from '../transformGpuBridge';

export interface BuildMoveGpuTranslationTransformArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  reuseSourceId?: string | null;
  dx: number;
  dy: number;
  previousDx: number;
  previousDy: number;
  canvasWidth: number;
  canvasHeight: number;
}

export function buildMoveGpuTranslationTransform(
  args: BuildMoveGpuTranslationTransformArgs
): GpuTransformRenderParams | null {
  const reused = Boolean(args.reuseSourceId);
  const localSourceBounds: TransformBounds = reused
    ? { x: 0, y: 0, width: args.sourceBounds.width, height: args.sourceBounds.height }
    : args.sourceBounds;
  return buildTranslationGpuTransformParams({
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    baseLayerCanvas: args.sourceCanvas,
    sourceBounds: localSourceBounds,
    sourceTextureOrigin: reused ? [0, 0] : [args.sourceBounds.x, args.sourceBounds.y],
    dx: reused ? args.sourceBounds.x + args.dx : args.dx,
    dy: reused ? args.sourceBounds.y + args.dy : args.dy,
    previousDx: reused ? args.sourceBounds.x + args.previousDx : args.previousDx,
    previousDy: reused ? args.sourceBounds.y + args.previousDy : args.previousDy,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    moveSourceSelectionAndHole: !reused,
    sampleSelectionMaskAtSource: true,
    sourceBoundsSpace: reused ? 'source-local' : 'canvas',
  });
}
