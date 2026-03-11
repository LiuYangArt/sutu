import type { CurvesRuntimeError } from '@/types/curves';
import type { Rect } from '@/utils/strokeBuffer';

export function cloneCurvesSessionImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

export function errorDetailText(error: unknown): string | undefined {
  if (error instanceof Error) return error.stack ?? error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function createCurvesRuntimeError(args: {
  code: CurvesRuntimeError['code'];
  stage: CurvesRuntimeError['stage'];
  message: string;
  error?: unknown;
}): CurvesRuntimeError {
  return {
    code: args.code,
    stage: args.stage,
    message: args.message,
    detail: args.error === undefined ? undefined : errorDetailText(args.error),
  };
}

export function resolveSelectionDirtyRect(
  width: number,
  height: number,
  selectionBounds: { x: number; y: number; width: number; height: number } | null
): Rect {
  if (!selectionBounds) {
    return { left: 0, top: 0, right: width, bottom: height };
  }

  const left = Math.max(0, Math.floor(selectionBounds.x));
  const top = Math.max(0, Math.floor(selectionBounds.y));
  const right = Math.min(width, Math.ceil(selectionBounds.x + selectionBounds.width));
  const bottom = Math.min(height, Math.ceil(selectionBounds.y + selectionBounds.height));
  if (right <= left || bottom <= top) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  return { left, top, right, bottom };
}
