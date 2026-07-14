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

export function upsertFloatingSelectionSession(
  args: UpsertFloatingSelectionSessionArgs
): Readonly<FloatingSelectionSession> {
  validateLocalOwner(args);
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
  if (!currentSession || currentSession.status !== 'active') return null;
  if (
    currentSession.sessionId !== binding.sessionId ||
    currentSession.layerId !== binding.layerId ||
    currentSession.revision !== binding.revision
  ) {
    return null;
  }
  logLifecycle('bind', binding);
  return currentSession;
}

export function hasFloatingSelectionSession(): boolean {
  return currentSession?.status === 'active';
}

export function finalizeFloatingSelectionSession(
  reason: string = 'external'
): Readonly<FloatingSelectionSession> | null {
  if (!currentSession || currentSession.status !== 'active') return null;
  const finalizing = currentSession;
  finalizing.status = 'finalizing';
  logLifecycle('finalize', {
    sessionId: finalizing.sessionId,
    layerId: finalizing.layerId,
    reason,
  });
  return finalizing;
}

export function closeFinalizedFloatingSelectionSession(sessionId: string): boolean {
  if (!currentSession || currentSession.sessionId !== sessionId) return false;
  if (currentSession.status !== 'finalizing') return false;
  currentSession.status = 'closed';
  currentSession = null;
  return true;
}

export function invalidateFloatingSelectionSession(
  reason: string = 'external'
): Readonly<FloatingSelectionSession> | null {
  if (!currentSession) return null;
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

export function clearFloatingSelectionSession(
  discardHistoryEntry?: (entryId: string) => void
): void {
  const closing = currentSession;
  currentSession = null;
  if (closing?.historyEntryId) {
    discardHistoryEntry?.(closing.historyEntryId);
    closing.historyEntryId = null;
  }
}

export function peekFloatingSelectionSession(): Readonly<FloatingSelectionSession> | null {
  return currentSession;
}
