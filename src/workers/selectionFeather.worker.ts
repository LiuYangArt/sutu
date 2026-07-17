import {
  combineMasks,
  normalizeLayerAlphaMask,
  traceMaskToPaths,
} from '@/utils/selectionAlgorithms';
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
      // place and transfer the same buffer back.
      source: MaskPayload;
      documentWidth: number;
      documentHeight: number;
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
    if (
      operation.source.width !== operation.documentWidth ||
      operation.source.height !== operation.documentHeight
    ) {
      throw new Error(
        `Layer alpha source size ${operation.source.width}x${operation.source.height} does not match document size ${operation.documentWidth}x${operation.documentHeight}`
      );
    }
    mask = normalizeLayerAlphaMask(maskFromPayload(operation.source));
  }
  return {
    mask,
    bounds: deriveBounds(mask),
    path: traceMaskToPaths(mask),
  };
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (event) => {
  const payload = event.data;
  if (payload?.type !== 'run_selection_mask_operation') return;
  const startedAt = performance.now();
  try {
    const result = runOperation(payload.operation);
    // For replace-from-layer-alpha the mask wraps the transferred-in buffer, so
    // hand the same buffer back instead of copying a second full-canvas one.
    const buffer =
      payload.operation.kind === 'replace-from-layer-alpha'
        ? (result.mask.data.buffer as ArrayBuffer)
        : new Uint8ClampedArray(result.mask.data).buffer;
    console.info('[SelectionFeatherWorker]', {
      requestId: payload.requestId,
      kind: payload.operation.kind,
      radius:
        payload.operation.kind === 'commit-shape'
          ? payload.operation.featherRadiusPx
          : payload.operation.kind === 'feather-current'
            ? payload.operation.radiusPx
            : 0,
      durationMs: performance.now() - startedAt,
      status: 'completed',
    });
    workerScope.postMessage(
      {
        type: 'selection_mask_operation_done',
        requestId: payload.requestId,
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
      requestId: payload.requestId,
      reason: String(error),
    });
  }
};
