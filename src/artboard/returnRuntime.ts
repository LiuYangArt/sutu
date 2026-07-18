export type ArtboardReturnPhase = 'transitioning' | 'capturing' | 'persisting' | 'retrying';

export interface ArtboardReturnRuntimeState {
  generation: number;
  boardId: string;
  itemId: string;
  phase: ArtboardReturnPhase;
  startedAtMs: number;
  error: string | null;
}

export interface ArtboardReturnGeneration {
  boardId: string;
  itemId: string;
  generation: number;
}

let nextGeneration = 0;
let activeReturn: ArtboardReturnRuntimeState | null = null;
let captureLease: Promise<void> | null = null;
let releaseCaptureLease: (() => void) | null = null;
let retryCurrentCommit: (() => Promise<void>) | null = null;

export function beginReturnTransition(
  boardId: string,
  itemId: string
): ArtboardReturnGeneration | null {
  if (
    activeReturn?.boardId === boardId &&
    activeReturn.itemId === itemId &&
    (activeReturn.phase === 'transitioning' || activeReturn.phase === 'capturing')
  ) {
    return null;
  }
  const generation = ++nextGeneration;
  activeReturn = {
    boardId,
    itemId,
    generation,
    phase: 'transitioning',
    startedAtMs: performance.now(),
    error: null,
  };
  captureLease = new Promise<void>((resolve) => {
    releaseCaptureLease = resolve;
  });
  return { boardId, itemId, generation };
}

export function getArtboardReturnRuntimeState(): ArtboardReturnRuntimeState | null {
  return activeReturn ? { ...activeReturn } : null;
}

export function isReturnGenerationCurrent(token: ArtboardReturnGeneration): boolean {
  return (
    activeReturn?.generation === token.generation &&
    activeReturn.boardId === token.boardId &&
    activeReturn.itemId === token.itemId
  );
}

export function setReturnPhase(
  token: ArtboardReturnGeneration,
  phase: ArtboardReturnPhase,
  error: string | null = null
): boolean {
  if (!isReturnGenerationCurrent(token) || !activeReturn) return false;
  activeReturn = { ...activeReturn, phase, error };
  return true;
}

export function releaseReturnCaptureLease(token: ArtboardReturnGeneration): void {
  if (!isReturnGenerationCurrent(token)) return;
  releaseCaptureLease?.();
  releaseCaptureLease = null;
  captureLease = null;
}

export async function waitForReturnCaptureLease(): Promise<void> {
  await captureLease;
}

export function retainReturnRetry(
  token: ArtboardReturnGeneration,
  retry: () => Promise<void>
): void {
  if (isReturnGenerationCurrent(token)) retryCurrentCommit = retry;
}

export async function retryReturnCommit(): Promise<boolean> {
  if (!activeReturn || !retryCurrentCommit) return false;
  activeReturn = { ...activeReturn, phase: 'retrying', error: null };
  await retryCurrentCommit();
  return true;
}

export function settleReturnCommit(token: ArtboardReturnGeneration): void {
  if (!isReturnGenerationCurrent(token)) return;
  releaseReturnCaptureLease(token);
  activeReturn = null;
  retryCurrentCommit = null;
}

export function invalidateReturnRuntime(): void {
  releaseCaptureLease?.();
  releaseCaptureLease = null;
  captureLease = null;
  activeReturn = null;
  retryCurrentCommit = null;
  nextGeneration += 1;
}

export function resetReturnRuntimeForTests(): void {
  invalidateReturnRuntime();
  nextGeneration = 0;
}
