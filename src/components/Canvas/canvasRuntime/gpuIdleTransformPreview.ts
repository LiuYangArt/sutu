import type { GpuTransformRenderParams } from '@/gpu';
import type { FloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { buildMoveGpuTranslationTransform } from '../moveTool/gpuTranslationTransform';

export function buildIdleMoveTransformPreview(args: {
  session: Readonly<FloatingSelectionSession> | null;
  canvasWidth: number;
  canvasHeight: number;
}): GpuTransformRenderParams | null {
  const { session } = args;
  if (
    !session ||
    session.ownerTool !== 'move' ||
    session.status !== 'active' ||
    !session.sourceId
  ) {
    return null;
  }
  const transform = buildMoveGpuTranslationTransform({
    layerId: session.layerId,
    sourceId: session.sourceId,
    sourceCanvas: session.floatingCanvas,
    sourceBounds: session.sourceBounds,
    reuseSourceId: session.sourceId,
    dx: session.offsetX,
    dy: session.offsetY,
    previousDx: session.offsetX,
    previousDy: session.offsetY,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
  });
  return transform ? { ...transform, quality: 'preview' } : null;
}
