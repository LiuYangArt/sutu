import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { readCanvasImageData, type SelectionPreviewData } from '../moveToolSelectionPreview';
import {
  estimateCanvasBytes,
  estimateImageDataBytes,
  logMoveSelectionPerfDiag,
} from './moveSelectionPerfTracking';

interface PersistSharedSelectionSessionArgs {
  sessionId: string;
  layerId: string;
  selectionMask: ImageData;
  localMask?: ImageData | null;
  baseCanvas: HTMLCanvasElement;
  selection: SelectionPreviewData;
  sourceId?: string | null;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  historyEntryId?: string | null;
  selectionBefore?: SelectionSnapshot;
}

export function persistSharedSelectionSession({
  sessionId,
  layerId,
  selection,
  localMask: providedLocalMask = null,
  sourceId = null,
  offsetX,
  offsetY,
  width,
  height,
  historyEntryId = null,
  selectionBefore,
}: PersistSharedSelectionSessionArgs): boolean {
  const localMask = readCanvasImageData(selection.maskCanvas) ?? providedLocalMask;
  if (!localMask) {
    clearFloatingSelectionSession();
    return false;
  }

  const revision = useSelectionStore.getState().selectionMaskBuildId;
  const upsertStartedAt = performance.now();
  upsertFloatingSelectionSession({
    sessionId,
    layerId,
    ownerTool: 'move',
    sourceBounds: {
      x: selection.bounds.left,
      y: selection.bounds.top,
      width: selection.bounds.right - selection.bounds.left,
      height: selection.bounds.bottom - selection.bounds.top,
    },
    mask: localMask,
    floatingCanvas: selection.floatingCanvas,
    sourceId,
    offsetX,
    offsetY,
    canvasWidth: width,
    canvasHeight: height,
    revision,
    historyEntryId,
    selectionBefore,
  });
  logMoveSelectionPerfDiag('floating-session-upsert', {
    sessionId,
    layerId,
    bytes: estimateImageDataBytes(localMask) + estimateCanvasBytes(selection.floatingCanvas),
    cpuDurationMs: performance.now() - upsertStartedAt,
  });
  return true;
}
