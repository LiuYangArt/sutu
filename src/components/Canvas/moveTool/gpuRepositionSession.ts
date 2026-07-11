import { peekFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import type { CommitMoveSelectionGpuParams } from '../canvasRuntime/useCanvasGpuMovePreviewPipeline';

export function getMoveSessionPreviousDestBeforeTiles(): CommitMoveSelectionGpuParams['previousDestBeforeTiles'] {
  const session = peekFloatingSelectionSession();
  return session?.ownerTool === 'move' ? session.lastDestBeforeTiles : null;
}
