import { documentTarget, sameDocument } from '@/document/transactions';
import { moveSessionMachine } from '@/components/Canvas/moveTool/moveSessionMachine';
import type { TransformBounds } from '@/types/transform';
import type { SelectionSnapshot } from '@/stores/selection';

export type FloatingSelectionOwnerTool = 'transform' | 'move';

export type FloatingSelectionSessionStatus = 'active' | 'finalizing' | 'closed';

export interface FloatingSelectionSession {
  readonly sessionId: string;
  readonly layerId: string;
  readonly ownerTool: FloatingSelectionOwnerTool;
  readonly sourceBounds: TransformBounds;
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
  readonly status: FloatingSelectionSessionStatus;
}

export interface FloatingSelectionSessionBinding {
  sessionId: string;
  layerId: string;
  revision: number;
}

interface UpsertFloatingSelectionSessionArgs {
  sessionId?: string;
  layerId: string;
  ownerTool: FloatingSelectionOwnerTool;
  sourceBounds: TransformBounds;
  mask: ImageData;
  floatingCanvas: HTMLCanvasElement;
  baseCanvas?: HTMLCanvasElement;
  sourceId?: string | null;
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
  revision: number;
  historyEntryId?: string | null;
  historySnapshotMode?: 'gpu' | 'cpu';
  cpuBeforeImage?: ImageData | null;
  selectionBefore?: SelectionSnapshot;
}

interface MutableFloatingSelectionSession {
  sessionId: string;
  layerId: string;
  ownerTool: FloatingSelectionOwnerTool;
  sourceBounds: TransformBounds;
  mask: ImageData;
  floatingCanvas: HTMLCanvasElement;
  baseCanvas: HTMLCanvasElement;
  sourceId: string | null;
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
  revision: number;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
  selectionBefore?: SelectionSnapshot;
  status: FloatingSelectionSessionStatus;
}

let currentSession: MutableFloatingSelectionSession | null = null;
let moveSessionProjectionCache: MutableFloatingSelectionSession | null = null;

function createSessionId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `floating-session-${Date.now()}-${random}`;
}

function validateLocalOwner(args: UpsertFloatingSelectionSessionArgs): void {
  const width = Math.ceil(args.sourceBounds.width);
  const height = Math.ceil(args.sourceBounds.height);
  if (width <= 0 || height <= 0) {
    throw new Error('Floating selection source bounds must be non-empty');
  }
  if (args.mask.width !== width || args.mask.height !== height) {
    throw new Error('Floating selection mask must match source bounds');
  }
  if (args.floatingCanvas.width !== width || args.floatingCanvas.height !== height) {
    throw new Error('Floating selection canvas must match source bounds');
  }
}

function logLifecycle(event: 'create' | 'bind' | 'finalize' | 'invalidate', detail: object): void {
  if (!import.meta.env.DEV || import.meta.env.MODE === 'test') return;
  console.debug('[FloatingSelectionSession]', { event, ...detail });
}

function syncMoveProjectionCache(projection: {
  sessionId: string;
  layerId: string;
  sourceBounds: TransformBounds;
  localMask: ImageData;
  floatingCanvas: HTMLCanvasElement;
  baseCanvas: HTMLCanvasElement;
  sourceId: string | null;
  offsetX: number;
  offsetY: number;
  canvasWidth: number;
  canvasHeight: number;
  revision: number;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
  selectionBefore?: SelectionSnapshot;
  status: FloatingSelectionSessionStatus;
}): Readonly<FloatingSelectionSession> {
  const next: MutableFloatingSelectionSession = moveSessionProjectionCache ?? {
    sessionId: projection.sessionId,
    layerId: projection.layerId,
    ownerTool: 'move',
    sourceBounds: projection.sourceBounds,
    mask: projection.localMask,
    floatingCanvas: projection.floatingCanvas,
    baseCanvas: projection.baseCanvas,
    sourceId: projection.sourceId,
    offsetX: projection.offsetX,
    offsetY: projection.offsetY,
    canvasWidth: projection.canvasWidth,
    canvasHeight: projection.canvasHeight,
    revision: projection.revision,
    historyEntryId: projection.historyEntryId,
    historySnapshotMode: projection.historySnapshotMode,
    cpuBeforeImage: projection.cpuBeforeImage,
    selectionBefore: projection.selectionBefore,
    status: projection.status,
  };
  next.sessionId = projection.sessionId;
  next.layerId = projection.layerId;
  next.ownerTool = 'move';
  next.sourceBounds = projection.sourceBounds;
  next.mask = projection.localMask;
  next.floatingCanvas = projection.floatingCanvas;
  next.baseCanvas = projection.baseCanvas;
  next.sourceId = projection.sourceId;
  next.offsetX = projection.offsetX;
  next.offsetY = projection.offsetY;
  next.canvasWidth = projection.canvasWidth;
  next.canvasHeight = projection.canvasHeight;
  next.revision = projection.revision;
  next.historyEntryId = projection.historyEntryId;
  next.historySnapshotMode = projection.historySnapshotMode;
  next.cpuBeforeImage = projection.cpuBeforeImage;
  next.selectionBefore = projection.selectionBefore;
  next.status = projection.status;
  moveSessionProjectionCache = next;
  return next;
}

let moveOrigin: { id: string; target: ReturnType<typeof documentTarget> } | undefined;
export function moveOriginCurrent(id: string) {
  return !moveOrigin || moveOrigin.id !== id || sameDocument(moveOrigin.target);
}
function createMoveProjection(
  args: UpsertFloatingSelectionSessionArgs
): Readonly<FloatingSelectionSession> {
  const sessionId = args.sessionId ?? createSessionId();
  const projection = moveSessionMachine.upsertFloating({
    sessionId,
    layerId: args.layerId,
    sourceBounds: args.sourceBounds,
    localMask: args.mask,
    floatingCanvas: args.floatingCanvas,
    baseCanvas: args.baseCanvas ?? args.floatingCanvas,
    gpuSourceId: args.sourceId ?? null,
    historyEntryId: args.historyEntryId ?? null,
    historySnapshotMode: args.historySnapshotMode ?? 'gpu',
    cpuBeforeImage: args.cpuBeforeImage ?? null,
    selectionBefore: args.selectionBefore,
    accumulatedOffset: { dx: args.offsetX, dy: args.offsetY },
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    revision: args.revision,
  });
  moveOrigin = { id: sessionId, target: documentTarget() };
  return syncMoveProjectionCache(projection);
}

function peekMoveProjection(): Readonly<FloatingSelectionSession> | null {
  const projection = moveSessionMachine.getProjection();
  if (!projection) return null;
  return syncMoveProjectionCache(projection);
}

export function upsertFloatingSelectionSession(
  args: UpsertFloatingSelectionSessionArgs
): Readonly<FloatingSelectionSession> {
  validateLocalOwner(args);
  if (args.ownerTool === 'move') {
    currentSession = null;
    const next = createMoveProjection(args);
    logLifecycle('create', {
      sessionId: next.sessionId,
      layerId: next.layerId,
      ownerTool: next.ownerTool,
      revision: next.revision,
    });
    return next;
  }

  moveSessionMachine.clear('transform-session-created');
  moveSessionProjectionCache = null;
  const next: MutableFloatingSelectionSession = {
    sessionId: args.sessionId ?? createSessionId(),
    layerId: args.layerId,
    ownerTool: args.ownerTool,
    sourceBounds: args.sourceBounds,
    mask: args.mask,
    floatingCanvas: args.floatingCanvas,
    baseCanvas: args.baseCanvas ?? args.floatingCanvas,
    sourceId: args.sourceId ?? null,
    offsetX: args.offsetX,
    offsetY: args.offsetY,
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
    revision: args.revision,
    historyEntryId: args.historyEntryId ?? null,
    historySnapshotMode: args.historySnapshotMode ?? 'gpu',
    cpuBeforeImage: args.cpuBeforeImage ?? null,
    selectionBefore: args.selectionBefore,
    status: 'active',
  };
  currentSession = next;
  logLifecycle('create', {
    sessionId: next.sessionId,
    layerId: next.layerId,
    ownerTool: next.ownerTool,
    revision: next.revision,
  });
  return next;
}

export function bindFloatingSelectionSession(
  binding: FloatingSelectionSessionBinding
): Readonly<FloatingSelectionSession> | null {
  const session = currentSession ?? peekMoveProjection();
  if (!session || session.status !== 'active') return null;
  if (
    session.sessionId !== binding.sessionId ||
    session.layerId !== binding.layerId ||
    session.revision !== binding.revision
  ) {
    return null;
  }
  logLifecycle('bind', binding);
  return session;
}

export function hasFloatingSelectionSession(): boolean {
  return (
    currentSession?.status === 'active' ||
    moveSessionMachine.hasActiveFloating() ||
    moveSessionMachine.isTransferred()
  );
}

export function transferFloatingSelectionSession(
  sessionId: string,
  token: string
): Readonly<FloatingSelectionSession> | null {
  const transferred = moveSessionMachine.transferToTransform(sessionId, token);
  return transferred ? syncMoveProjectionCache(transferred) : null;
}

export function restoreTransferredFloatingSelectionSession(
  sessionId: string,
  token: string
): boolean {
  const restored = moveSessionMachine.restoreTransferred(sessionId, token);
  if (restored) peekMoveProjection();
  return restored;
}

export function releaseTransferredFloatingSelectionSession(
  sessionId: string,
  token: string
): Readonly<FloatingSelectionSession> | null {
  const session = peekMoveProjection();
  if (!session || session.sessionId !== sessionId) return null;
  if (!moveSessionMachine.closeTransferred(sessionId, token)) return null;
  moveSessionProjectionCache = null;
  return session;
}

export function finalizeFloatingSelectionSession(
  reason: string = 'external'
): Readonly<FloatingSelectionSession> | null {
  if (currentSession?.status === 'active') {
    const finalizing = currentSession;
    finalizing.status = 'finalizing';
    logLifecycle('finalize', {
      sessionId: finalizing.sessionId,
      layerId: finalizing.layerId,
      reason,
    });
    return finalizing;
  }

  const finalized = moveSessionMachine.beginAnchoring(reason);
  if (!finalized) return null;
  logLifecycle('finalize', {
    sessionId: finalized.sessionId,
    layerId: finalized.layerId,
    reason,
  });
  return peekMoveProjection();
}

export function closeFinalizedFloatingSelectionSession(sessionId: string): boolean {
  if (currentSession?.sessionId === sessionId) {
    if (currentSession.status !== 'finalizing') return false;
    currentSession.status = 'closed';
    currentSession = null;
    return true;
  }
  const closed = moveSessionMachine.closeAnchored(sessionId);
  if (closed) {
    moveSessionProjectionCache = null;
  }
  return closed;
}

export function closeTransferredFloatingSelectionSession(
  sessionId: string
): Readonly<FloatingSelectionSession> | null {
  if (currentSession?.sessionId === sessionId) {
    if (currentSession.status !== 'active') return null;
    const closing = currentSession;
    closing.status = 'closed';
    currentSession = null;
    return closing;
  }

  const session = peekMoveProjection();
  if (!session || session.sessionId !== sessionId || session.status !== 'active') return null;
  if (!moveSessionMachine.closeFloating(sessionId)) return null;
  moveSessionProjectionCache = null;
  return session;
}

export function invalidateFloatingSelectionSession(
  reason: string = 'external'
): Readonly<FloatingSelectionSession> | null {
  if (currentSession) {
    const closing = currentSession;
    closing.status = 'closed';
    currentSession = null;
    logLifecycle('invalidate', {
      sessionId: closing.sessionId,
      layerId: closing.layerId,
      reason,
    });
    return closing;
  }

  const closing = moveSessionMachine.invalidate(reason);
  if (!closing) return null;
  const session: Readonly<FloatingSelectionSession> = {
    sessionId: closing.sessionId,
    layerId: closing.layerId,
    ownerTool: 'move',
    sourceBounds: closing.sourceBounds,
    mask: closing.localMask,
    floatingCanvas: closing.floatingCanvas,
    baseCanvas: closing.baseCanvas,
    sourceId: closing.sourceId,
    offsetX: closing.offsetX,
    offsetY: closing.offsetY,
    canvasWidth: closing.canvasWidth,
    canvasHeight: closing.canvasHeight,
    revision: closing.revision,
    historyEntryId: closing.historyEntryId,
    historySnapshotMode: closing.historySnapshotMode,
    cpuBeforeImage: closing.cpuBeforeImage,
    selectionBefore: closing.selectionBefore,
    status: 'closed',
  };
  logLifecycle('invalidate', {
    sessionId: session.sessionId,
    layerId: session.layerId,
    reason,
  });
  moveSessionProjectionCache = null;
  return session;
}

export function clearFloatingSelectionSession(
  discardHistoryEntry?: (entryId: string) => void
): void {
  const closing = currentSession;
  currentSession = null;
  if (closing?.historyEntryId) {
    discardHistoryEntry?.(closing.historyEntryId);
    closing.historyEntryId = null;
  }
  moveSessionMachine.clear('clear-floating-selection-session', { discardHistoryEntry });
  moveSessionProjectionCache = null;
}

export function peekFloatingSelectionSession(): Readonly<FloatingSelectionSession> | null {
  return currentSession ?? peekMoveProjection();
}
