import {
  logMoveSelectionPerfDiag,
  type MoveSelectionPerfEventName,
  type MoveSelectionPerfEventPayload,
} from '../moveSelectionPerfDiag';

export { logMoveSelectionPerfDiag };

export function estimateImageDataBytes(image: ImageData | null | undefined): number {
  return image ? image.width * image.height * 4 : 0;
}

export function estimateCanvasBytes(canvas: HTMLCanvasElement | null | undefined): number {
  return canvas ? canvas.width * canvas.height * 4 : 0;
}

export function measureMoveSelectionPerfPhase<T>(
  event: MoveSelectionPerfEventName,
  payload: MoveSelectionPerfEventPayload,
  run: () => T
): T {
  const startedAt = performance.now();
  try {
    return run();
  } finally {
    logMoveSelectionPerfDiag(event, {
      ...payload,
      cpuDurationMs: performance.now() - startedAt,
    });
  }
}

export function logMoveSelectionPerfPhaseEnd(
  event: MoveSelectionPerfEventName,
  startedAt: number,
  payload: MoveSelectionPerfEventPayload = {}
): void {
  logMoveSelectionPerfDiag(event, {
    ...payload,
    cpuDurationMs: performance.now() - startedAt,
  });
}
