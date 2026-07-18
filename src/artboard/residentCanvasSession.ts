export interface ResidentCanvasSession {
  boardId: string;
  itemId: string;
  generation: number;
  documentRevision: string;
  state: 'ready' | 'leased-for-return' | 'invalid';
}

let nextGeneration = 0;
let residentSession: ResidentCanvasSession | null = null;

export function establishResidentCanvasSession(args: {
  boardId: string;
  itemId: string;
  documentRevision: string;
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
  documentRevision?: string;
}): boolean {
  return Boolean(
    residentSession &&
    residentSession.state === 'ready' &&
    residentSession.boardId === args.boardId &&
    residentSession.itemId === args.itemId &&
    (args.documentRevision === undefined ||
      residentSession.documentRevision === args.documentRevision)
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

export function invalidateResidentCanvasSession(): void {
  if (residentSession) residentSession = { ...residentSession, state: 'invalid' };
}

export function resetResidentCanvasSessionForTests(): void {
  residentSession = null;
  nextGeneration = 0;
}
