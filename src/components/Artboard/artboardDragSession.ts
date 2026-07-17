import type { ArtboardDocumentV1, ArtboardItemV1, ArtboardViewportState } from '@/artboard/types';
import {
  collectMoveSnap,
  computeZoomedViewport,
  createMoveSnapTargetCache,
  type GuideLine,
  type MoveSnapTargetCache,
} from '@/artboard/interactionRuntime';
import { startArtboardPerf } from '@/artboard/perf';
import { roundBoardValue } from '@/artboard/utils';
import { hasExceededArtboardItemDragThreshold } from '@/components/Artboard/interactionUtils';

export type ViewportInteractionSource = 'pan' | 'zoom-drag' | 'wheel' | 'flush';

export type ArtboardDragInteraction =
  | {
      kind: 'pan';
      pointerId: number;
      originClientX: number;
      originClientY: number;
      viewport: ArtboardViewportState;
    }
  | {
      kind: 'move-item';
      pointerId: number;
      itemId: string;
      item: ArtboardItemV1;
      originX: number;
      originY: number;
      originClientX: number;
      originClientY: number;
      startTransform: ArtboardItemV1['transform'];
      dragActivated: boolean;
      snapTargets: MoveSnapTargetCache;
    }
  | {
      kind: 'zoom-drag';
      pointerId: number;
      originClientY: number;
      viewport: ArtboardViewportState;
      centerX: number;
      centerY: number;
    };

export interface ArtboardDragSessionHost {
  getContainer: () => HTMLDivElement | null;
  getBoard: () => ArtboardDocumentV1 | null;
  getRenderViewport: () => ArtboardViewportState | null;
  setTransientViewport: (
    viewport: ArtboardViewportState,
    source: ViewportInteractionSource
  ) => void;
  commitViewport: (sourceHint?: ViewportInteractionSource) => void;
  clearTransientViewport: () => void;
  setTransientItemTransform: (itemId: string, transform: ArtboardItemV1['transform']) => void;
  commitItemTransform: (itemId: string) => void;
  clearTransientItemTransform: (itemId: string) => void;
  setGuides: (guides: GuideLine[]) => void;
}

function toBoardPoint(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  scale: number,
  offsetX: number,
  offsetY: number
): { x: number; y: number } {
  return {
    x: (clientX - rect.left - offsetX) / scale,
    y: (clientY - rect.top - offsetY) / scale,
  };
}

/**
 * Owns every Artboard browse-mode drag session (pan / zoom-drag / move-item).
 *
 * All sessions capture their pointer on the workspace container and share one
 * lifecycle on the container's pointer handlers — there is intentionally no
 * parallel window-listener termination path. `usePointerDrag` is not reused
 * here: its contract is a single onChange stream with one finish callback,
 * while Artboard sessions must distinguish commit (pointerup) from rollback
 * (pointercancel / lost capture / blur) and carry snap guides and transient
 * item transforms that the hook cannot express.
 *
 * Termination semantics:
 * - pointerup: the session is taken out first and commits exactly once; the
 *   trailing lostpointercapture after release is an idempotent no-op;
 * - pointercancel / unexpected lostpointercapture / window blur: rollback —
 *   transient viewport or item transform is dropped, nothing is committed;
 * - pointerleave never ends a session, and modifier changes mid-drag never
 *   switch pan/zoom ownership.
 */
export class ArtboardDragSessionManager {
  private interaction: ArtboardDragInteraction | null = null;

  constructor(private readonly resolveHost: () => ArtboardDragSessionHost) {}

  private get host(): ArtboardDragSessionHost {
    return this.resolveHost();
  }

  hasActiveSession(): boolean {
    return this.interaction !== null;
  }

  startPan(pointerId: number, clientX: number, clientY: number): boolean {
    const viewport = this.host.getRenderViewport();
    const container = this.host.getContainer();
    if (!viewport || !container) return false;
    this.interaction = {
      kind: 'pan',
      pointerId,
      originClientX: clientX,
      originClientY: clientY,
      viewport,
    };
    this.capturePointer(container, pointerId);
    return true;
  }

  startZoomDrag(
    pointerId: number,
    originClientY: number,
    centerX: number,
    centerY: number
  ): boolean {
    const viewport = this.host.getRenderViewport();
    const container = this.host.getContainer();
    if (!viewport || !container) return false;
    this.interaction = {
      kind: 'zoom-drag',
      pointerId,
      originClientY,
      viewport,
      centerX,
      centerY,
    };
    this.capturePointer(container, pointerId);
    return true;
  }

  startMoveItem(
    pointerId: number,
    item: ArtboardItemV1,
    transform: ArtboardItemV1['transform'],
    clientX: number,
    clientY: number
  ): boolean {
    const container = this.host.getContainer();
    const viewport = this.host.getRenderViewport();
    const board = this.host.getBoard();
    if (!container || !viewport || !board) return false;
    const rect = container.getBoundingClientRect();
    const point = toBoardPoint(
      clientX,
      clientY,
      rect,
      viewport.scale,
      viewport.offsetX,
      viewport.offsetY
    );
    this.interaction = {
      kind: 'move-item',
      pointerId,
      itemId: item.id,
      item,
      originX: point.x,
      originY: point.y,
      originClientX: clientX,
      originClientY: clientY,
      startTransform: { ...transform },
      dragActivated: false,
      snapTargets: createMoveSnapTargetCache(board.items, item.id),
    };
    this.capturePointer(container, pointerId);
    return true;
  }

  handlePointerMove(event: PointerEvent): void {
    const interaction = this.interaction;
    if (!interaction || event.pointerId !== interaction.pointerId) return;
    const board = this.host.getBoard();
    const container = this.host.getContainer();
    const viewport = this.host.getRenderViewport();
    if (!board || !container || !viewport) return;
    const rect = container.getBoundingClientRect();

    if (interaction.kind === 'pan') {
      const finishFramePerf = startArtboardPerf('browse pan frame', {
        interaction: 'pan',
        item_count: board.items.length,
      });
      this.host.setTransientViewport(
        {
          scale: interaction.viewport.scale,
          offsetX: interaction.viewport.offsetX + (event.clientX - interaction.originClientX),
          offsetY: interaction.viewport.offsetY + (event.clientY - interaction.originClientY),
        },
        'pan'
      );
      finishFramePerf({ status: 'transient' });
      return;
    }

    if (interaction.kind === 'zoom-drag') {
      const delta = (interaction.originClientY - event.clientY) * 0.01;
      const finishFramePerf = startArtboardPerf('browse pan frame', {
        interaction: 'zoom-drag',
        item_count: board.items.length,
      });
      this.host.setTransientViewport(
        computeZoomedViewport({
          viewport: interaction.viewport,
          scale: interaction.viewport.scale * (1 + delta),
          centerX: interaction.centerX,
          centerY: interaction.centerY,
        }),
        'zoom-drag'
      );
      finishFramePerf({ status: 'transient' });
      return;
    }

    if (!interaction.dragActivated) {
      if (
        !hasExceededArtboardItemDragThreshold({
          originClientX: interaction.originClientX,
          originClientY: interaction.originClientY,
          nextClientX: event.clientX,
          nextClientY: event.clientY,
        })
      ) {
        return;
      }
      interaction.dragActivated = true;
    }
    const boardPoint = toBoardPoint(
      event.clientX,
      event.clientY,
      rect,
      viewport.scale,
      viewport.offsetX,
      viewport.offsetY
    );
    const deltaX = boardPoint.x - interaction.originX;
    const deltaY = boardPoint.y - interaction.originY;
    const finishFramePerf = startArtboardPerf('browse move frame', {
      item_id: interaction.itemId,
      item_count: board.items.length,
    });
    const snapped = collectMoveSnap({
      item: {
        documentSize: interaction.item.documentSize,
        transform: interaction.startTransform,
      },
      snapTargets: interaction.snapTargets,
      proposedX: interaction.startTransform.x + deltaX,
      proposedY: interaction.startTransform.y + deltaY,
      gridEnabled: board.gridEnabled,
      snapEnabled: board.snapEnabled,
    });
    this.host.setTransientItemTransform(interaction.itemId, {
      ...interaction.startTransform,
      x: roundBoardValue(snapped.x),
      y: roundBoardValue(snapped.y),
    });
    this.host.setGuides(snapped.guides);
    finishFramePerf({ status: 'transient' });
  }

  handlePointerUp(event: PointerEvent): void {
    const interaction = this.takeInteraction(event.pointerId);
    if (!interaction) return;
    this.releasePointerCapture(interaction.pointerId);
    this.host.setGuides([]);
    if (interaction.kind === 'pan' || interaction.kind === 'zoom-drag') {
      this.host.commitViewport(interaction.kind);
      return;
    }
    this.host.commitItemTransform(interaction.itemId);
  }

  handlePointerCancel(event: PointerEvent): void {
    this.cancelPointer(event.pointerId);
  }

  /** Rolls back the session owned by this pointer, if any (pointercancel /
   * unexpected capture loss / window blur / gesture adapter cancel). */
  cancelPointer(pointerId: number): void {
    const interaction = this.takeInteraction(pointerId);
    if (!interaction) return;
    this.releasePointerCapture(interaction.pointerId);
    this.rollback(interaction);
  }

  handleLostPointerCapture(event: PointerEvent): void {
    // Sessions finished via pointerup/pointercancel are already gone, so a
    // trailing lostpointercapture is an idempotent no-op; only an unexpected
    // loss rolls the session back.
    const interaction = this.takeInteraction(event.pointerId);
    if (!interaction) return;
    this.rollback(interaction);
  }

  handleWindowBlur(): void {
    const interaction = this.interaction;
    if (!interaction) return;
    this.interaction = null;
    this.releasePointerCapture(interaction.pointerId);
    this.rollback(interaction);
  }

  /** Drops any active session without committing (board switch, inline edit, unmount). */
  reset(): void {
    const interaction = this.interaction;
    this.interaction = null;
    if (interaction) {
      this.releasePointerCapture(interaction.pointerId);
    }
    this.host.setGuides([]);
  }

  private takeInteraction(pointerId: number): ArtboardDragInteraction | null {
    const interaction = this.interaction;
    if (!interaction || interaction.pointerId !== pointerId) return null;
    this.interaction = null;
    return interaction;
  }

  private rollback(interaction: ArtboardDragInteraction): void {
    this.host.setGuides([]);
    if (interaction.kind === 'move-item') {
      this.host.clearTransientItemTransform(interaction.itemId);
      return;
    }
    this.host.clearTransientViewport();
  }

  private capturePointer(container: HTMLDivElement, pointerId: number): void {
    if (typeof container.setPointerCapture !== 'function') return;
    try {
      container.setPointerCapture(pointerId);
    } catch {
      // Ignore pointer capture failures on platform/browser edge cases.
    }
  }

  private releasePointerCapture(pointerId: number): void {
    const container = this.host.getContainer();
    if (!container || typeof container.releasePointerCapture !== 'function') return;
    try {
      container.releasePointerCapture(pointerId);
    } catch {
      // Ignore pointer release failures on platform/browser edge cases.
    }
  }
}
