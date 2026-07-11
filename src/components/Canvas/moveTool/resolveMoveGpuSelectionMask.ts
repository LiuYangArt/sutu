import type { SelectionSnapshot } from '@/stores/selection';
import { readCanvasImageData, type SelectionPreviewData } from '../moveToolSelectionPreview';

export function resolveMoveGpuSelectionMask(args: {
  selectionData: SelectionPreviewData;
  selectionBefore: SelectionSnapshot | undefined;
  usesSharedSelectionSession: boolean;
}): ImageData | null {
  if (args.usesSharedSelectionSession) {
    return readCanvasImageData(args.selectionData.maskCanvas);
  }
  return args.selectionBefore?.selectionMask ?? null;
}
