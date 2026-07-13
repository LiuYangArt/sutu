import type { GpuTransformRenderParams } from '@/gpu';
import type { TransformBounds } from '@/types/transform';
import { buildTranslationGpuTransformParams } from '../transformGpuBridge';

const MOVE_TRANSLATION_DIRTY_PADDING_PX = 4;

export interface BuildMoveGpuTranslationTransformArgs {
  layerId: string;
  sourceId: string;
  sourceCanvas: HTMLCanvasElement;
  sourceBounds: TransformBounds;
  dx: number;
  dy: number;
  previousDx: number;
  previousDy: number;
  canvasWidth: number;
  canvasHeight: number;
}

function clampDirtyRect(
  rect: { left: number; top: number; right: number; bottom: number },
  width: number,
  height: number
): GpuTransformRenderParams['dirtyRect'] | null {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(width, Math.ceil(rect.right));
  const bottom = Math.min(height, Math.ceil(rect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function computeCanvasSpaceDirtyRect(
  args: BuildMoveGpuTranslationTransformArgs
): GpuTransformRenderParams['dirtyRect'] | null {
  const sourceRight = args.sourceBounds.x + args.sourceBounds.width;
  const sourceBottom = args.sourceBounds.y + args.sourceBounds.height;
  const left = Math.min(
    args.sourceBounds.x,
    args.sourceBounds.x + args.previousDx,
    args.sourceBounds.x + args.dx
  );
  const top = Math.min(
    args.sourceBounds.y,
    args.sourceBounds.y + args.previousDy,
    args.sourceBounds.y + args.dy
  );
  const right = Math.max(sourceRight, sourceRight + args.previousDx, sourceRight + args.dx);
  const bottom = Math.max(sourceBottom, sourceBottom + args.previousDy, sourceBottom + args.dy);
  return clampDirtyRect(
    {
      left: left - MOVE_TRANSLATION_DIRTY_PADDING_PX,
      top: top - MOVE_TRANSLATION_DIRTY_PADDING_PX,
      right: right + MOVE_TRANSLATION_DIRTY_PADDING_PX,
      bottom: bottom + MOVE_TRANSLATION_DIRTY_PADDING_PX,
    },
    args.canvasWidth,
    args.canvasHeight
  );
}

export function buildMoveGpuTranslationTransform(
  args: BuildMoveGpuTranslationTransformArgs
): GpuTransformRenderParams | null {
  const localSourceBounds: TransformBounds = {
    x: 0,
    y: 0,
    width: args.sourceBounds.width,
    height: args.sourceBounds.height,
  };
  const dirtyRect = computeCanvasSpaceDirtyRect(args);
  const transform = buildTranslationGpuTransformParams({
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    sourceBounds: localSourceBounds,
    sourceTextureOrigin: [0, 0],
    dx: args.sourceBounds.x + args.dx,
    dy: args.sourceBounds.y + args.dy,
    previousDx: args.sourceBounds.x + args.previousDx,
    previousDy: args.sourceBounds.y + args.previousDy,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    moveSourceSelectionAndHole: false,
    sampleSelectionMaskAtSource: true,
    sourceBoundsSpace: 'source-local',
  });
  if (!transform || !dirtyRect) return null;
  return { ...transform, dirtyRect };
}

export function buildMoveGpuInitialPlacementTransform(
  args: BuildMoveGpuTranslationTransformArgs
): GpuTransformRenderParams | null {
  return buildTranslationGpuTransformParams({
    layerId: args.layerId,
    sourceId: args.sourceId,
    sourceCanvas: args.sourceCanvas,
    sourceBounds: args.sourceBounds,
    sourceTextureOrigin: [args.sourceBounds.x, args.sourceBounds.y],
    dx: args.dx,
    dy: args.dy,
    previousDx: args.previousDx,
    previousDy: args.previousDy,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    moveSourceSelectionAndHole: true,
    sampleSelectionMaskAtSource: true,
    sourceBoundsSpace: 'canvas',
  });
}
