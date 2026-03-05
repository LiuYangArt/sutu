import { findNearestPsAspectRatio, parseAspectRatio } from './psAspectRatio';

export interface SmartCanvasResizePlan {
  targetRatio: string;
  targetWidth: number;
  targetHeight: number;
  changed: boolean;
}

export function computeSmartCanvasResizePlan(
  canvasWidth: number,
  canvasHeight: number
): SmartCanvasResizePlan {
  const safeWidth = Math.max(1, Math.round(canvasWidth));
  const safeHeight = Math.max(1, Math.round(canvasHeight));
  const targetRatio = findNearestPsAspectRatio(safeWidth, safeHeight);
  const parsedRatio = parseAspectRatio(targetRatio) ?? { id: '1:1', width: 1, height: 1 };

  const currentValue = safeWidth / safeHeight;
  const targetValue = parsedRatio.width / parsedRatio.height;
  const epsilon = 1e-4;

  if (Math.abs(currentValue - targetValue) <= epsilon) {
    return {
      targetRatio,
      targetWidth: safeWidth,
      targetHeight: safeHeight,
      changed: false,
    };
  }

  if (currentValue < targetValue) {
    const targetWidth = Math.max(safeWidth, Math.ceil(safeHeight * targetValue));
    return {
      targetRatio,
      targetWidth,
      targetHeight: safeHeight,
      changed: targetWidth !== safeWidth,
    };
  }

  const targetHeight = Math.max(safeHeight, Math.ceil(safeWidth / targetValue));
  return {
    targetRatio,
    targetWidth: safeWidth,
    targetHeight,
    changed: targetHeight !== safeHeight,
  };
}
