export type FloatingSelectionOwnerTool = 'transform' | 'move';

export type FloatingSelectionSessionStatus = 'active' | 'finalizing' | 'closed';

export interface FloatingSelectionSession {
  sessionId: string;
  layerId: string;
  selectionMask: ImageData;
  baseImage: ImageData;
  floatingImage: ImageData;
  offsetX: number;
  offsetY: number;
  ownerTool: FloatingSelectionOwnerTool;
  status: FloatingSelectionSessionStatus;
  canvasWidth: number;
  canvasHeight: number;
}

interface UpsertFloatingSelectionSessionArgs {
  layerId: string;
  selectionMask: ImageData;
  baseImage: ImageData;
  floatingImage: ImageData;
  offsetX: number;
  offsetY: number;
  ownerTool: FloatingSelectionOwnerTool;
  canvasWidth: number;
  canvasHeight: number;
  sessionId?: string;
}

let currentSession: FloatingSelectionSession | null = null;

function createSessionId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `floating-session-${Date.now()}-${random}`;
}

function cloneImageData(image: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
}

function cloneSession(session: FloatingSelectionSession): FloatingSelectionSession {
  return {
    ...session,
    selectionMask: cloneImageData(session.selectionMask),
    baseImage: cloneImageData(session.baseImage),
    floatingImage: cloneImageData(session.floatingImage),
  };
}

function masksHaveSameAlpha(a: ImageData, b: ImageData): boolean {
  if (a === b) return true;
  if (a.width !== b.width || a.height !== b.height) return false;
  if (a.data.length !== b.data.length) return false;
  for (let i = 3; i < a.data.length; i += 4) {
    if (a.data[i] !== b.data[i]) return false;
  }
  return true;
}

function logLifecycle(
  event: 'create' | 'bind' | 'reuse' | 'finalize' | 'invalidate',
  detail: object
) {
  if (!import.meta.env.DEV || import.meta.env.MODE === 'test') return;
  console.debug('[FloatingSelectionSession]', { event, ...detail });
}

export function upsertFloatingSelectionSession(
  args: UpsertFloatingSelectionSessionArgs
): FloatingSelectionSession {
  const canReuseSessionId =
    !!currentSession &&
    currentSession.layerId === args.layerId &&
    masksHaveSameAlpha(currentSession.selectionMask, args.selectionMask);
  const next: FloatingSelectionSession = {
    sessionId:
      args.sessionId ?? (canReuseSessionId ? currentSession!.sessionId : createSessionId()),
    layerId: args.layerId,
    selectionMask: cloneImageData(args.selectionMask),
    baseImage: cloneImageData(args.baseImage),
    floatingImage: cloneImageData(args.floatingImage),
    offsetX: args.offsetX,
    offsetY: args.offsetY,
    ownerTool: args.ownerTool,
    status: 'active',
    canvasWidth: args.canvasWidth,
    canvasHeight: args.canvasHeight,
  };
  currentSession = next;

  logLifecycle(canReuseSessionId ? 'reuse' : 'create', {
    sessionId: next.sessionId,
    layerId: next.layerId,
    ownerTool: next.ownerTool,
    offsetX: next.offsetX,
    offsetY: next.offsetY,
  });

  return cloneSession(next);
}

export function bindFloatingSelectionSession(
  layerId: string,
  selectionMask: ImageData
): FloatingSelectionSession | null {
  if (!currentSession || currentSession.status !== 'active') return null;
  if (currentSession.layerId !== layerId) return null;
  if (!masksHaveSameAlpha(currentSession.selectionMask, selectionMask)) return null;

  logLifecycle('bind', {
    sessionId: currentSession.sessionId,
    layerId,
    ownerTool: currentSession.ownerTool,
  });
  return cloneSession(currentSession);
}

export function hasFloatingSelectionSession(): boolean {
  return !!currentSession && currentSession.status === 'active';
}

export function finalizeFloatingSelectionSession(
  reason: string = 'external'
): FloatingSelectionSession | null {
  if (!currentSession || currentSession.status !== 'active') return null;
  const finalizing: FloatingSelectionSession = {
    ...currentSession,
    status: 'finalizing',
  };
  currentSession = null;
  logLifecycle('finalize', {
    sessionId: finalizing.sessionId,
    layerId: finalizing.layerId,
    reason,
  });
  return cloneSession(finalizing);
}

export function invalidateFloatingSelectionSession(
  reason: string = 'external'
): FloatingSelectionSession | null {
  if (!currentSession) return null;
  const closing: FloatingSelectionSession = {
    ...currentSession,
    status: 'closed',
  };
  currentSession = null;
  logLifecycle('invalidate', {
    sessionId: closing.sessionId,
    layerId: closing.layerId,
    reason,
  });
  return cloneSession(closing);
}

export function clearFloatingSelectionSession(): void {
  currentSession = null;
}

export function peekFloatingSelectionSession(): FloatingSelectionSession | null {
  if (!currentSession) return null;
  return cloneSession(currentSession);
}
