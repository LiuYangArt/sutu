import { peekFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import type { GpuStrokeHistoryTileSnapshot } from '@/gpu';

export function getMoveSessionPreviousDestBeforeTiles(): GpuStrokeHistoryTileSnapshot | null {
  const session = peekFloatingSelectionSession();
  return session?.ownerTool === 'move' ? session.lastDestBeforeTiles : null;
}
