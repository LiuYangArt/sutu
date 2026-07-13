import type { SelectionSnapshot } from '@/stores/selection';
import { readCanvasImageData, type SelectionPreviewData } from '../moveToolSelectionPreview';

export function resolveMoveGpuSelectionMask(args: {
  selectionData: SelectionPreviewData;
  selectionBefore?: SelectionSnapshot;
  usesSharedSelectionSession?: boolean;
}): ImageData | null {
  void args.selectionBefore;
  void args.usesSharedSelectionSession;
  return readCanvasImageData(args.selectionData.maskCanvas);
}
