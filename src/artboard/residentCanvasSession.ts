/**
 * The canvas still mounted on the GPU after returning to the board. Re-entering the same
 * canvas can skip hydration only while the GPU holds the content version the registry
 * has for it; load operations change versions, so a stale session is never reused.
 */
export interface ResidentCanvasSession {
  boardId: string;
  itemId: string;
  generation: number;
  documentRevision: string;
  /** Registry version the GPU content corresponds to. */
  contentVersion: number;
  state: 'ready' | 'leased-for-return' | 'invalid';
}

let nextGeneration = 0;
let residentSession: ResidentCanvasSession | null = null;

export function establishResidentCanvasSession(args: {
  boardId: string;
  itemId: string;
  documentRevision: string;
  contentVersion: number;
}): ResidentCanvasSession {
  residentSession = {
    ...args,
    generation: ++nextGeneration,
    state: 'ready',
  };
  return { ...residentSession };
}

export function getResidentCanvasSession(): ResidentCanvasSession | null {
  return residentSession ? { ...residentSession } : null;
}

export function canReuseResidentCanvasSession(args: {
  boardId: string;
  itemId: string;
  contentVersion: number | null;
}): boolean {
  return Boolean(
    residentSession &&
    residentSession.state === 'ready' &&
    residentSession.boardId === args.boardId &&
    residentSession.itemId === args.itemId &&
    args.contentVersion !== null &&
    residentSession.contentVersion === args.contentVersion
  );
}

export function setResidentCanvasSessionState(
  boardId: string,
  itemId: string,
  state: ResidentCanvasSession['state']
): void {
  if (residentSession?.boardId !== boardId || residentSession.itemId !== itemId) return;
  residentSession = { ...residentSession, state };
}

/** After a capture, the GPU content of the resident canvas is the new registry version. */
export function setResidentCanvasContentVersion(
  boardId: string,
  itemId: string,
  contentVersion: number
): void {
  if (residentSession?.boardId !== boardId || residentSession.itemId !== itemId) return;
  residentSession = { ...residentSession, contentVersion };
}

export function invalidateResidentCanvasSession(): void {
  if (residentSession) residentSession = { ...residentSession, state: 'invalid' };
}

export function resetResidentCanvasSessionForTests(): void {
  residentSession = null;
  nextGeneration = 0;
}
