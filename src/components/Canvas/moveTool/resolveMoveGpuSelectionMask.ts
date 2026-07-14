import type { SelectionSnapshot } from '@/stores/selection';
import { readCanvasImageData, type SelectionPreviewData } from '../moveToolSelectionPreview';
import { moveSessionMachine } from './moveSessionMachine';

export function resolveMoveGpuSelectionMask(args: {
  sessionId?: string;
  selectionData: SelectionPreviewData;
  selectionBefore?: SelectionSnapshot;
  usesSharedSelectionSession?: boolean;
}): ImageData | null {
  void args.selectionBefore;
  void args.usesSharedSelectionSession;
  const machineProjection = args.sessionId ? moveSessionMachine.getProjection() : null;
  if (machineProjection && machineProjection.sessionId === args.sessionId) {
    return machineProjection.localMask;
  }
  return readCanvasImageData(args.selectionData.maskCanvas);
}
