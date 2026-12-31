import type { MoveSession } from './useMoveToolTypes';

type Surface = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D };
export function createMoveSession(
  pointerId: number,
  sessionId: string,
  activeLayerId: string,
  canvasX: number,
  canvasY: number,
  layer: Surface,
  preview: Surface
): MoveSession {
  return {
    pointerId,
    sessionId,
    layerId: activeLayerId,
    mode: 'full',
    startX: canvasX,
    startY: canvasY,
    latestX: canvasX,
    latestY: canvasY,
    deltaX: 0,
    deltaY: 0,
    renderedDeltaX: Number.NaN,
    renderedDeltaY: Number.NaN,
    moved: false,
    cancelled: false,
    sourceCanvas: layer.canvas,
    layerCtx: layer.ctx,
    previewCanvas: preview.canvas,
    previewCtx: preview.ctx,
    selectionData: null,
    anchorOffsetX: 0,
    anchorOffsetY: 0,
    historyPromise: Promise.resolve(),
    historyError: null,
    previewBackend: 'cpu-canvas',
    gpuSourceId: null,
    gpuHistoryEntryId: null,
    gpuReady: false,
    usesSharedSelectionSession: false,
    sharedGpuSourceId: null,
    historySnapshotMode: 'gpu',
    cpuBeforeImage: null,
  };
}

let nextMoveSessionId = 1;
export function createMoveSessionId(): string {
  const sessionId = `move-${nextMoveSessionId}`;
  nextMoveSessionId += 1;
  return sessionId;
}
