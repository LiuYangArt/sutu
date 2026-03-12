import type { SelectionMode, SelectionPoint } from '@/stores/selection';

export function createSelectionPoint(
  x: number,
  y: number,
  type: 'freehand' | 'polygonal' = 'freehand'
): SelectionPoint {
  return { x, y, type };
}

export function deriveSelectionMode(isShift: boolean, isCtrl: boolean): SelectionMode {
  if (isShift && isCtrl) return 'intersect';
  if (isShift) return 'add';
  if (isCtrl) return 'subtract';
  return 'new';
}

export function shiftMarqueePreview(args: {
  startPoint: SelectionPoint;
  resizePoint: SelectionPoint;
  previousPoint: SelectionPoint;
  currentPoint: SelectionPoint;
}): {
  startPoint: SelectionPoint;
  resizePoint: SelectionPoint;
} {
  const deltaX = args.currentPoint.x - args.previousPoint.x;
  const deltaY = args.currentPoint.y - args.previousPoint.y;

  return {
    startPoint: {
      ...args.startPoint,
      x: args.startPoint.x + deltaX,
      y: args.startPoint.y + deltaY,
    },
    resizePoint: {
      ...args.resizePoint,
      x: args.resizePoint.x + deltaX,
      y: args.resizePoint.y + deltaY,
    },
  };
}
