import type { SelectionSnapshot } from '@/stores/selection';
import {
  bindFloatingSelectionSession,
  peekFloatingSelectionSession,
  releaseTransferredFloatingSelectionSession,
  restoreTransferredFloatingSelectionSession,
  transferFloatingSelectionSession,
  type FloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import type { TransformBounds } from '@/types/transform';

export interface FloatingSelectionTransformHandoff {
  readonly token: string;
  readonly sessionId: string;
  readonly layerId: string;
  readonly originalSourceBounds: TransformBounds;
  readonly currentBounds: TransformBounds;
  readonly mask: ImageData;
  readonly floatingCanvas: HTMLCanvasElement;
  readonly baseCanvas: HTMLCanvasElement;
  readonly sourceId: string | null;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly revision: number;
  readonly historyEntryId: string | null;
  readonly historySnapshotMode: 'gpu' | 'cpu';
  readonly cpuBeforeImage: ImageData | null;
  readonly selectionBefore?: SelectionSnapshot;
  readonly selectionAtEntry: SelectionSnapshot;
}

function toHandoff(
  session: Readonly<FloatingSelectionSession>,
  selectionAtEntry: SelectionSnapshot,
  token: string
): FloatingSelectionTransformHandoff {
  return {
    token,
    sessionId: session.sessionId,
    layerId: session.layerId,
    originalSourceBounds: session.sourceBounds,
    currentBounds: {
      x: session.sourceBounds.x + session.offsetX,
      y: session.sourceBounds.y + session.offsetY,
      width: session.sourceBounds.width,
      height: session.sourceBounds.height,
    },
    mask: session.mask,
    floatingCanvas: session.floatingCanvas,
    baseCanvas: session.baseCanvas,
    sourceId: session.sourceId,
    offsetX: session.offsetX,
    offsetY: session.offsetY,
    canvasWidth: session.canvasWidth,
    canvasHeight: session.canvasHeight,
    revision: session.revision,
    historyEntryId: session.historyEntryId,
    historySnapshotMode: session.historySnapshotMode,
    cpuBeforeImage: session.cpuBeforeImage,
    selectionBefore: session.selectionBefore,
    selectionAtEntry,
  };
}

export function beginFloatingSelectionTransformHandoff(
  layerId: string,
  selectionAtEntry: SelectionSnapshot
): FloatingSelectionTransformHandoff | null {
  const handle = peekFloatingSelectionSession();
  if (!handle || handle.ownerTool !== 'move' || handle.status !== 'active') return null;
  const bound = bindFloatingSelectionSession({
    sessionId: handle.sessionId,
    layerId,
    revision: handle.revision,
  });
  if (!bound || bound.ownerTool !== 'move') return null;
  const token = `transform-handoff-${crypto.randomUUID()}`;
  const transferred = transferFloatingSelectionSession(bound.sessionId, token);
  return transferred ? toHandoff(transferred, selectionAtEntry, token) : null;
}

export function isFloatingSelectionTransformHandoffActive(
  handoff: FloatingSelectionTransformHandoff
): boolean {
  const current = peekFloatingSelectionSession();
  return (
    current?.ownerTool === 'move' &&
    current.status === 'active' &&
    current.sessionId === handoff.sessionId &&
    current.layerId === handoff.layerId &&
    current.sourceId === handoff.sourceId &&
    current.historyEntryId === handoff.historyEntryId &&
    current.offsetX === handoff.offsetX &&
    current.offsetY === handoff.offsetY
  );
}

export function restoreFloatingSelectionTransformHandoff(
  handoff: FloatingSelectionTransformHandoff
): boolean {
  return restoreTransferredFloatingSelectionSession(handoff.sessionId, handoff.token);
}

export function releaseFloatingSelectionTransformHandoff(
  handoff: FloatingSelectionTransformHandoff
): boolean {
  return !!releaseTransferredFloatingSelectionSession(handoff.sessionId, handoff.token);
}
