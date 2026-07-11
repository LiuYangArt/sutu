import { finalizeFloatingSelectionSession as finalizeFloatingSelectionSessionStore } from '@/stores/floatingSelectionSession';
import { useSelectionStore } from '@/stores/selection';
import type { GpuStrokeHistoryTileSnapshot } from '@/gpu';

interface FinalizeMoveFloatingSelectionSessionArgs<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
> {
  reason: string;
  session: TSession | null;
  setSession: (session: TSession | null) => void;
  clearPreviewRaf: () => void;
  resetSessionToBase: (session: TSession) => void;
  clearMoveSelectionGpuPreview?: (sourceIds?: readonly string[], reason?: string) => void;
  destroyMoveSelectionTileSnapshot?: (snapshot: GpuStrokeHistoryTileSnapshot) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  compositeAndRender: () => void;
}

export function finalizeMoveFloatingSelectionSession<
  TSession extends { mode: string; cancelled: boolean; layerId: string },
>({
  reason,
  session,
  setSession,
  clearPreviewRaf,
  resetSessionToBase,
  clearMoveSelectionGpuPreview,
  destroyMoveSelectionTileSnapshot,
  markLayerDirty,
  updateThumbnail,
  compositeAndRender,
}: FinalizeMoveFloatingSelectionSessionArgs<TSession>): void {
  if (session && session.mode === 'selection') {
    setSession(null);
    clearPreviewRaf();
    session.cancelled = true;
    useSelectionStore.getState().cancelMove();
    resetSessionToBase(session);
  }

  const finalized = finalizeFloatingSelectionSessionStore(reason);
  if (finalized?.lastDestBeforeTiles) {
    destroyMoveSelectionTileSnapshot?.(finalized.lastDestBeforeTiles);
  }
  if (!finalized || finalized.ownerTool === 'transform') {
    compositeAndRender();
    return;
  }

  if (reason === 'history-undo' || reason === 'history-redo') {
    if (finalized.sourceId) {
      clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
    }
    return;
  }

  if (finalized.sourceId) {
    clearMoveSelectionGpuPreview?.([finalized.sourceId], reason);
  }
  markLayerDirty(finalized.layerId);
  updateThumbnail(finalized.layerId);
  compositeAndRender();
}
