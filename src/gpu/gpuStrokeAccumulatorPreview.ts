import type { Rect } from '@/utils/strokeBuffer';

export type StrokeAccumulatorPreviewUpdateRectSource = 'combined-dirty' | 'batch-union';

export function shouldUseBatchUnionRectForStrokeAccumulatorPreview(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  const flag = (window as unknown as { __gpuBrushUseBatchUnionRect?: boolean })
    .__gpuBrushUseBatchUnionRect;
  if (typeof flag === 'boolean') {
    return flag;
  }
  return true;
}

export function mergeStrokeAccumulatorPendingPreviewRect(args: {
  currentRect: Rect | null;
  nextRect: Rect | null;
  hasDirtyRect: (rect: Rect) => boolean;
}): Rect | null {
  const { currentRect, nextRect, hasDirtyRect } = args;
  if (!nextRect || !hasDirtyRect(nextRect)) {
    return currentRect;
  }

  if (!currentRect) {
    return { ...nextRect };
  }

  return {
    left: Math.min(currentRect.left, nextRect.left),
    top: Math.min(currentRect.top, nextRect.top),
    right: Math.max(currentRect.right, nextRect.right),
    bottom: Math.max(currentRect.bottom, nextRect.bottom),
  };
}

export function resolveStrokeAccumulatorPreviewUpdateRect(args: {
  combinedDirtyRect: Rect;
  pendingPreviewRect: Rect | null;
  useBatchUnionRect: boolean;
  hasDirtyRect: (rect: Rect) => boolean;
}): {
  rect: Rect;
  source: StrokeAccumulatorPreviewUpdateRectSource;
  pendingPreviewRect: Rect | null;
} {
  const { combinedDirtyRect, pendingPreviewRect, useBatchUnionRect, hasDirtyRect } = args;
  if (!useBatchUnionRect) {
    return {
      rect: combinedDirtyRect,
      source: 'combined-dirty',
      pendingPreviewRect,
    };
  }

  if (pendingPreviewRect && hasDirtyRect(pendingPreviewRect)) {
    return {
      rect: { ...pendingPreviewRect },
      source: 'batch-union',
      pendingPreviewRect: null,
    };
  }

  return {
    rect: combinedDirtyRect,
    source: 'combined-dirty',
    pendingPreviewRect: null,
  };
}
