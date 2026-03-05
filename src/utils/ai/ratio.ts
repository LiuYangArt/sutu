import type { AiResolution } from '@/types/ai';
import type { SelectionBounds } from '@/stores/selection';
import { findNearestPsAspectRatio } from './psAspectRatio';

export function computeGenerationRatio(params: {
  canvasWidth: number;
  canvasHeight: number;
  selectionEnabled: boolean;
  hasSelection: boolean;
  selectionBounds?: SelectionBounds | null;
}): string {
  const selection = params.selectionBounds;
  const useSelection =
    params.selectionEnabled &&
    params.hasSelection &&
    !!selection &&
    selection.width > 0 &&
    selection.height > 0;
  if (useSelection) {
    return findNearestPsAspectRatio(selection.width, selection.height);
  }
  return findNearestPsAspectRatio(params.canvasWidth, params.canvasHeight);
}

export function resolutionToReferencePixels(resolution: AiResolution): number {
  switch (resolution) {
    case '2K':
      return 2048;
    case '4K':
      return 4096;
    case '1K':
    default:
      return 1024;
  }
}
