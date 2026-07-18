import {
  analyzeLayerAlphaMask,
  combineMasks,
  traceMaskToPaths,
  type AlphaMaskBounds,
} from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import { featherSelectionMask } from '@/utils/selectionFeather';

type SelectionMode = 'new' | 'add' | 'subtract' | 'intersect';
type SelectionPoint = {
  x: number;
  y: number;
  type?: 'freehand' | 'polygonal';
};
type SelectionBounds = { x: number; y: number; width: number; height: number };
type MaskPayload = { width: number; height: number; buffer: ArrayBuffer };

type WorkerOperation =
  | {
      kind: 'commit-shape';
      path: SelectionPoint[];
      mode: SelectionMode;
      featherRadiusPx: number;
      baseMask: MaskPayload | null;
      baseBounds: SelectionBounds | null;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: MaskPayload;
      sourceBounds: SelectionBounds;
      radiusPx: number;
    }
  | {
      kind: 'replace-from-layer-alpha';
      // Buffer ownership was transferred from the main thread; normalize in
      // place and transfer the same buffer back with the mask-ready message.
      source: MaskPayload;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'outline-from-mask';
      // Display-only outline rebuild for an exact mask the main thread already
      // owns (transform commit, invert, undo without a cached outline). The
      // buffer is not returned; only display LODs come back.
      source: MaskPayload;
    };

type WorkerRequest = {
  type: 'run_selection_mask_operation';
  requestId: number;
  operation: WorkerOperation;
};

function maskFromPayload(payload: MaskPayload): ImageData {
  return new ImageData(new Uint8ClampedArray(payload.buffer), payload.width, payload.height);
}

function rasterizePath(path: SelectionPoint[], width: number, height: number): ImageData {
  const result = new ImageData(width, height);
  if (path.length < 3) return result;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of path) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }

  const originX = Math.max(0, Math.floor(minX) - 1);
  const originY = Math.max(0, Math.floor(minY) - 1);
  const endX = Math.min(width, Math.ceil(maxX) + 2);
  const endY = Math.min(height, Math.ceil(maxY) + 2);
  const localWidth = Math.max(1, endX - originX);
  const localHeight = Math.max(1, endY - originY);
  const canvas = new OffscreenCanvas(localWidth, localHeight);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Selection feather Worker could not create 2D context');

  const start = path[0];
  if (!start) return result;
  context.fillStyle = 'white';
  context.beginPath();
  context.moveTo(start.x - originX, start.y - originY);
  for (let index = 1; index < path.length; index += 1) {
    const point = path[index];
    if (point) context.lineTo(point.x - originX, point.y - originY);
  }
  context.closePath();
  context.fill();

  const local = context.getImageData(0, 0, localWidth, localHeight);
  for (let y = 0; y < localHeight; y += 1) {
    const sourceStart = y * localWidth * 4;
    const sourceEnd = sourceStart + localWidth * 4;
    const targetStart = ((y + originY) * width + originX) * 4;
    result.data.set(local.data.subarray(sourceStart, sourceEnd), targetStart);
  }
  return result;
}

function deriveBounds(mask: ImageData): SelectionBounds | null {
  let minX = mask.width;
  let minY = mask.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      const alpha = mask.data[(y * mask.width + x) * 4 + 3] ?? 0;
      if (alpha <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function runOperation(operation: WorkerOperation): {
  mask: ImageData;
  bounds: SelectionBounds | null;
  path: SelectionPoint[][];
} {
  let mask: ImageData;
  if (operation.kind === 'commit-shape') {
    const hardShape = rasterizePath(
      operation.path,
      operation.documentWidth,
      operation.documentHeight
    );
    const hardBounds = deriveBounds(hardShape);
    const shape =
      operation.featherRadiusPx > 0 && hardBounds
        ? featherSelectionMask(hardShape, hardBounds, operation.featherRadiusPx)
        : hardShape;
    mask =
      operation.mode === 'new' || !operation.baseMask
        ? shape
        : combineMasks(maskFromPayload(operation.baseMask), shape, operation.mode);
  } else if (operation.kind === 'feather-current') {
    mask = featherSelectionMask(
      maskFromPayload(operation.sourceMask),
      operation.sourceBounds,
      operation.radiusPx
    );
  } else {
    throw new Error(`Unsupported single-phase selection operation: ${operation.kind}`);
  }
  return {
    mask,
    bounds: deriveBounds(mask),
    path: traceMaskToPaths(mask),
  };
}

function runOutlineGeneration(
  width: number,
  analysis: { bounds: AlphaMaskBounds | null; threshold: Uint8Array; thresholdPixelCount: number }
): MarchingAntsOutline | null {
  if (!analysis.bounds || analysis.thresholdPixelCount === 0) return null;
  return generateMarchingAntsOutline(analysis.threshold, width, analysis.bounds);
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (event) => {
  const payload = event.data;
  if (payload?.type !== 'run_selection_mask_operation') return;
  const startedAt = performance.now();
  const { operation, requestId } = payload;
  try {
    if (operation.kind === 'replace-from-layer-alpha') {
      if (
        operation.source.width !== operation.documentWidth ||
        operation.source.height !== operation.documentHeight
      ) {
        throw new Error(
          `Layer alpha source size ${operation.source.width}x${operation.source.height} does not match document size ${operation.documentWidth}x${operation.documentHeight}`
        );
      }
      // Phase A: single-pass prep (normalize + exact bounds + threshold bitmap),
      // then hand the exact mask back immediately so the real selection never
      // waits for display outline generation.
      const prepStartedAt = performance.now();
      const mask = maskFromPayload(operation.source);
      const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
      const prepMs = performance.now() - prepStartedAt;
      const buffer = mask.data.buffer as ArrayBuffer;
      workerScope.postMessage(
        {
          type: 'selection_mask_operation_mask_ready',
          requestId,
          width: mask.width,
          height: mask.height,
          buffer,
          hasSelection: analysis.bounds !== null,
          bounds: analysis.bounds,
          metrics: {
            prepMs,
            selectedPixelCount: analysis.selectedPixelCount,
            thresholdPixelCount: analysis.thresholdPixelCount,
          },
        },
        [buffer]
      );

      // Phase B: display-only marching ants LODs from the retained threshold
      // bitmap. Failures here must not roll back the exact mask.
      try {
        const outline = runOutlineGeneration(mask.width, analysis);
        console.info('[SelectionFeatherWorker]', {
          requestId,
          kind: operation.kind,
          prepMs,
          outlineMs: outline?.generationMs ?? 0,
          durationMs: performance.now() - startedAt,
          status: 'completed',
        });
        workerScope.postMessage({
          type: 'selection_mask_operation_outline_ready',
          requestId,
          outline,
        });
      } catch (outlineError) {
        console.error('[SelectionFeatherWorker] outline phase failed', {
          requestId,
          kind: operation.kind,
          bounds: analysis.bounds,
          thresholdPixelCount: analysis.thresholdPixelCount,
          error: String(outlineError),
        });
        workerScope.postMessage({
          type: 'selection_mask_operation_outline_error',
          requestId,
          reason: String(outlineError),
        });
      }
      return;
    }

    if (operation.kind === 'outline-from-mask') {
      const mask = maskFromPayload(operation.source);
      const analysis = analyzeLayerAlphaMask(mask, { normalize: false });
      try {
        const outline = runOutlineGeneration(mask.width, analysis);
        workerScope.postMessage({
          type: 'selection_mask_operation_outline_ready',
          requestId,
          outline,
          hasSelection: analysis.bounds !== null,
          bounds: analysis.bounds,
        });
      } catch (outlineError) {
        console.error('[SelectionFeatherWorker] outline rebuild failed', {
          requestId,
          kind: operation.kind,
          size: `${mask.width}x${mask.height}`,
          bounds: analysis.bounds,
          error: String(outlineError),
        });
        workerScope.postMessage({
          type: 'selection_mask_operation_outline_error',
          requestId,
          reason: String(outlineError),
        });
      }
      return;
    }

    const result = runOperation(operation);
    const buffer = new Uint8ClampedArray(result.mask.data).buffer;
    console.info('[SelectionFeatherWorker]', {
      requestId,
      kind: operation.kind,
      radius:
        operation.kind === 'commit-shape'
          ? operation.featherRadiusPx
          : operation.kind === 'feather-current'
            ? operation.radiusPx
            : 0,
      durationMs: performance.now() - startedAt,
      status: 'completed',
    });
    workerScope.postMessage(
      {
        type: 'selection_mask_operation_done',
        requestId,
        width: result.mask.width,
        height: result.mask.height,
        buffer,
        hasSelection: result.bounds !== null,
        path: result.path,
        bounds: result.bounds,
      },
      [buffer]
    );
  } catch (error) {
    workerScope.postMessage({
      type: 'selection_mask_operation_error',
      requestId,
      reason: String(error),
    });
  }
};
