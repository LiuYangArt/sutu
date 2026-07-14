import { useSelectionStore } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import type { UseMoveToolParams, MoveSession } from './useMoveToolTypes';
import { moveSessionMachine } from './moveSessionMachine';
import {
  clearCanvasWithOptionalClip,
  drawCanvasAtOffset,
  roundDelta,
  type CanvasRect,
} from '../moveToolRect';
import {
  computeFullMoveDirtyRect,
  computeSelectionMoveDirtyRect,
  createCanvasWithContext,
  renderSelectionPreview,
  type SelectionPreviewData,
} from '../moveToolSelectionPreview';
import { logMoveSelectionPerfDiag } from './moveSelectionPerfTracking';

function materializeSelectionFloatingCanvas(
  sourceCanvas: HTMLCanvasElement,
  selection: SelectionPreviewData
): SelectionPreviewData {
  const localWidth = selection.bounds.right - selection.bounds.left;
  const localHeight = selection.bounds.bottom - selection.bounds.top;
  const floating = createCanvasWithContext(localWidth, localHeight);
  if (!floating) return selection;
  floating.ctx.drawImage(sourceCanvas, -selection.bounds.left, -selection.bounds.top);
  floating.ctx.globalCompositeOperation = 'destination-in';
  floating.ctx.drawImage(selection.maskCanvas, 0, 0);
  floating.ctx.globalCompositeOperation = 'source-over';
  return { ...selection, floatingCanvas: floating.canvas };
}

export interface ApplyMovePreviewArgs {
  session: MoveSession;
  canvasX: number;
  canvasY: number;
  previewOnly: boolean;
  width: number;
  height: number;
  getPreviewClipRect: () => CanvasRect | null;
  clearMoveSelectionGpuPreview?: UseMoveToolParams['clearMoveSelectionGpuPreview'];
  renderMoveSelectionGpuPreview?: UseMoveToolParams['renderMoveSelectionGpuPreview'];
  discardCapturedStrokeHistory: UseMoveToolParams['discardCapturedStrokeHistory'];
  compositeAndRender: UseMoveToolParams['compositeAndRender'];
}

export function applyMovePreviewFrame({
  session,
  canvasX,
  canvasY,
  previewOnly,
  width,
  height,
  getPreviewClipRect,
  clearMoveSelectionGpuPreview,
  renderMoveSelectionGpuPreview,
  discardCapturedStrokeHistory,
  compositeAndRender,
}: ApplyMovePreviewArgs): void {
  const relativeOffsetX = roundDelta(canvasX - session.startX);
  const relativeOffsetY = roundDelta(canvasY - session.startY);
  const nextOffsetX = session.anchorOffsetX + relativeOffsetX;
  const nextOffsetY = session.anchorOffsetY + relativeOffsetY;
  if (session.renderedDeltaX === nextOffsetX && session.renderedDeltaY === nextOffsetY) {
    return;
  }

  const startMs = performance.now();
  const prevOffsetX = session.deltaX;
  const prevOffsetY = session.deltaY;
  session.deltaX = nextOffsetX;
  session.deltaY = nextOffsetY;
  session.renderedDeltaX = nextOffsetX;
  session.renderedDeltaY = nextOffsetY;
  if (relativeOffsetX !== 0 || relativeOffsetY !== 0) {
    session.moved = true;
  }

  if (session.mode === 'selection') {
    useSelectionMovePreviewStore
      .getState()
      .updatePreview(session.sessionId, relativeOffsetX, relativeOffsetY);
    if (moveSessionMachine.getProjection()?.sessionId === session.sessionId) {
      moveSessionMachine.updateOffset(session.sessionId, { dx: nextOffsetX, dy: nextOffsetY });
    }
  }

  if (session.mode === 'selection' && session.previewBackend === 'gpu-translation') {
    if (!session.gpuReady) {
      if (!session.selectionData) {
        throw new Error(
          `Selection move session ${session.sessionId} is missing selection data for GPU fallback preview`
        );
      }
      session.renderedDeltaX = Number.NaN;
      session.renderedDeltaY = Number.NaN;
      const fallbackSelection = materializeSelectionFloatingCanvas(
        session.sourceCanvas,
        session.selectionData
      );
      const visibleClip = previewOnly ? getPreviewClipRect() : null;
      const dirtyRect = computeSelectionMoveDirtyRect({
        bounds: fallbackSelection.bounds,
        prevOffsetX,
        prevOffsetY,
        nextOffsetX,
        nextOffsetY,
        width,
        height,
        clipRect: visibleClip,
      });
      clearCanvasWithOptionalClip({
        ctx: session.previewCtx,
        width,
        height,
        clipRect: null,
      });
      drawCanvasAtOffset(
        session.previewCtx,
        fallbackSelection.floatingCanvas,
        fallbackSelection.bounds.left + nextOffsetX,
        fallbackSelection.bounds.top + nextOffsetY,
        dirtyRect
      );
      compositeAndRender({
        clipRect: dirtyRect,
        movePreview: {
          layerId: session.layerId,
          canvas: session.previewCanvas,
          dirtyRect,
        },
      });
      return;
    }
    const rendered = renderMoveSelectionGpuPreview?.({
      sessionId: session.sessionId,
      dx: nextOffsetX,
      dy: nextOffsetY,
    });
    if (!rendered) {
      session.cancelled = true;
      discardCapturedStrokeHistory();
      useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
      if (session.gpuSourceId) {
        clearMoveSelectionGpuPreview?.([session.gpuSourceId], 'render-failed');
        session.gpuSourceId = null;
      }
      useSelectionStore.getState().cancelMove();
      compositeAndRender();
      console.error(
        new Error(
          `Failed to render GPU move preview ${session.sessionId} for layer ${session.layerId}`
        )
      );
      return;
    }
    logMoveSelectionPerfDiag('preview-frame', {
      sessionId: session.sessionId,
      backend: session.previewBackend,
      cpuDurationMs: performance.now() - startMs,
    });
    return;
  }
  const visibleClip = previewOnly ? getPreviewClipRect() : null;
  const dirtyRect =
    session.mode === 'selection' && session.selectionData
      ? computeSelectionMoveDirtyRect({
          bounds: session.selectionData.bounds,
          prevOffsetX,
          prevOffsetY,
          nextOffsetX,
          nextOffsetY,
          width,
          height,
          clipRect: visibleClip,
        })
      : computeFullMoveDirtyRect({
          prevOffsetX,
          prevOffsetY,
          nextOffsetX,
          nextOffsetY,
          width,
          height,
          clipRect: visibleClip,
        });

  if (session.mode === 'selection' && session.selectionData) {
    renderSelectionPreview({
      ctx: session.previewCtx,
      sourceCanvas: session.sourceCanvas,
      selection: session.selectionData,
      deltaX: nextOffsetX,
      deltaY: nextOffsetY,
      width,
      height,
      clipRect: dirtyRect,
    });
  } else {
    clearCanvasWithOptionalClip({
      ctx: session.previewCtx,
      width,
      height,
      clipRect: dirtyRect,
    });
    drawCanvasAtOffset(
      session.previewCtx,
      session.sourceCanvas,
      nextOffsetX,
      nextOffsetY,
      dirtyRect
    );
  }

  compositeAndRender({
    clipRect: dirtyRect,
    movePreview: {
      layerId: session.layerId,
      canvas: session.previewCanvas,
      dirtyRect,
    },
  });
  logMoveSelectionPerfDiag('preview-frame', {
    sessionId: session.sessionId,
    backend: session.previewBackend,
    cpuDurationMs: performance.now() - startMs,
  });
}
