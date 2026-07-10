import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import {
  composeFloatingImage,
  readCanvasImageData,
  type SelectionPreviewData,
} from '../moveToolSelectionPreview';
import {
  estimateImageDataBytes,
  logMoveSelectionPerfDiag,
  logMoveSelectionPerfPhaseEnd,
} from './moveSelectionPerfTracking';

interface PersistSharedSelectionSessionArgs {
  sessionId: string;
  layerId: string;
  selectionMask: ImageData;
  baseCanvas: HTMLCanvasElement;
  selection: SelectionPreviewData;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export function persistSharedSelectionSession({
  sessionId,
  layerId,
  selectionMask,
  baseCanvas,
  selection,
  offsetX,
  offsetY,
  width,
  height,
}: PersistSharedSelectionSessionArgs): boolean {
  const cloneStartedAt = performance.now();
  const baseImage = readCanvasImageData(baseCanvas);
  const floatingImage = composeFloatingImage({
    selection,
    offsetX,
    offsetY,
    width,
    height,
  });
  logMoveSelectionPerfPhaseEnd('floating-session-clone', cloneStartedAt, {
    sessionId,
    layerId,
    bytes:
      estimateImageDataBytes(selectionMask) +
      estimateImageDataBytes(baseImage) +
      estimateImageDataBytes(floatingImage),
  });

  if (!baseImage || !floatingImage) {
    clearFloatingSelectionSession();
    return false;
  }

  const upsertStartedAt = performance.now();
  upsertFloatingSelectionSession({
    layerId,
    selectionMask,
    baseImage,
    floatingImage,
    offsetX: 0,
    offsetY: 0,
    ownerTool: 'move',
    canvasWidth: width,
    canvasHeight: height,
  });
  logMoveSelectionPerfDiag('floating-session-upsert', {
    sessionId,
    layerId,
    bytes:
      estimateImageDataBytes(selectionMask) +
      estimateImageDataBytes(baseImage) +
      estimateImageDataBytes(floatingImage),
    cpuDurationMs: performance.now() - upsertStartedAt,
  });
  return true;
}
