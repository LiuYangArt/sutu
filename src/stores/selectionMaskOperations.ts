import type { SelectionBounds, SelectionMode, SelectionPoint } from './selection';
import { combineMasks, normalizeLayerAlphaMask } from '@/utils/selectionAlgorithms';
import { featherSelectionMask } from '@/utils/selectionFeather';
import { pathToMask, resolveSelectionGeometryFromMask } from './selectionGeometry';

export type SelectionMaskOperation =
  | {
      kind: 'commit-shape';
      path: SelectionPoint[];
      mode: SelectionMode;
      featherRadiusPx: number;
      baseMask: ImageData | null;
      baseBounds: SelectionBounds | null;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: ImageData;
      sourceBounds: SelectionBounds;
      radiusPx: number;
    }
  | {
      kind: 'replace-from-layer-alpha';
      // Exclusive readback/getImageData result; the adapter may transfer
      // ownership of its buffer instead of cloning it.
      source: ImageData;
      documentWidth: number;
      documentHeight: number;
    };

export type SelectionMaskOperationResult = {
  mask: ImageData;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
};

export interface SelectionMaskOperationAdapter {
  run: (
    operation: SelectionMaskOperation,
    requestId: number
  ) => Promise<SelectionMaskOperationResult>;
  terminate: (reason: string) => void;
}

export function translateSelectionMask(
  sourceMask: ImageData,
  dx: number,
  dy: number,
  width = sourceMask.width,
  height = sourceMask.height
): ImageData {
  const result = new ImageData(width, height);
  const offsetX = Math.round(dx);
  const offsetY = Math.round(dy);

  for (let sourceY = 0; sourceY < sourceMask.height; sourceY += 1) {
    const targetY = sourceY + offsetY;
    if (targetY < 0 || targetY >= height) continue;
    for (let sourceX = 0; sourceX < sourceMask.width; sourceX += 1) {
      const targetX = sourceX + offsetX;
      if (targetX < 0 || targetX >= width) continue;
      const sourceIndex = (sourceY * sourceMask.width + sourceX) * 4;
      const targetIndex = (targetY * width + targetX) * 4;
      result.data[targetIndex] = sourceMask.data[sourceIndex] ?? 0;
      result.data[targetIndex + 1] = sourceMask.data[sourceIndex + 1] ?? 0;
      result.data[targetIndex + 2] = sourceMask.data[sourceIndex + 2] ?? 0;
      result.data[targetIndex + 3] = sourceMask.data[sourceIndex + 3] ?? 0;
    }
  }
  return result;
}

type WorkerOperation =
  | (Omit<Extract<SelectionMaskOperation, { kind: 'commit-shape' }>, 'baseMask'> & {
      baseMask: { width: number; height: number; buffer: ArrayBuffer } | null;
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'feather-current' }>, 'sourceMask'> & {
      sourceMask: { width: number; height: number; buffer: ArrayBuffer };
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'replace-from-layer-alpha' }>, 'source'> & {
      source: { width: number; height: number; buffer: ArrayBuffer };
    });

type WorkerResponse =
  | {
      type: 'selection_mask_operation_done';
      requestId: number;
      width: number;
      height: number;
      buffer: ArrayBuffer;
      hasSelection: boolean;
      path: SelectionPoint[][];
      bounds: SelectionBounds | null;
    }
  | {
      type: 'selection_mask_operation_error';
      requestId: number;
      reason: string;
    };

function cloneImageDataPayload(mask: ImageData): {
  width: number;
  height: number;
  buffer: ArrayBuffer;
} {
  const data = new Uint8ClampedArray(mask.data);
  return { width: mask.width, height: mask.height, buffer: data.buffer };
}

function rasterizePathWithoutCanvas(
  path: SelectionPoint[],
  width: number,
  height: number
): ImageData {
  const mask = new ImageData(width, height);
  if (path.length < 3) return mask;
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  for (const point of path) {
    minX = Math.min(minX, Math.floor(point.x));
    minY = Math.min(minY, Math.floor(point.y));
    maxX = Math.max(maxX, Math.ceil(point.x));
    maxY = Math.max(maxY, Math.ceil(point.y));
  }
  const isInside = (x: number, y: number): boolean => {
    let inside = false;
    for (
      let index = 0, previous = path.length - 1;
      index < path.length;
      previous = index, index += 1
    ) {
      const a = path[index];
      const b = path[previous];
      if (!a || !b) continue;
      if (a.y > y === b.y > y) continue;
      const crossingX = ((b.x - a.x) * (y - a.y)) / (b.y - a.y || 1e-6) + a.x;
      if (x < crossingX) inside = !inside;
    }
    return inside;
  };
  for (let y = Math.max(0, minY); y < Math.min(height, maxY); y += 1) {
    for (let x = Math.max(0, minX); x < Math.min(width, maxX); x += 1) {
      if (!isInside(x + 0.5, y + 0.5)) continue;
      const target = (y * width + x) * 4;
      mask.data[target] = 255;
      mask.data[target + 1] = 255;
      mask.data[target + 2] = 255;
      mask.data[target + 3] = 255;
    }
  }
  return mask;
}

function assertLayerAlphaSourceSize(
  operation: Extract<SelectionMaskOperation, { kind: 'replace-from-layer-alpha' }>,
  source: { width: number; height: number }
): void {
  if (source.width !== operation.documentWidth || source.height !== operation.documentHeight) {
    throw new Error(
      `Layer alpha source size ${source.width}x${source.height} does not match document size ${operation.documentWidth}x${operation.documentHeight}`
    );
  }
}

function runOperationLocally(operation: SelectionMaskOperation): SelectionMaskOperationResult {
  let mask: ImageData;
  if (operation.kind === 'commit-shape') {
    const shapeMask =
      import.meta.env.MODE === 'test'
        ? rasterizePathWithoutCanvas(
            operation.path,
            operation.documentWidth,
            operation.documentHeight
          )
        : pathToMask(operation.path, operation.documentWidth, operation.documentHeight);
    const shapeGeometry = resolveSelectionGeometryFromMask(shapeMask);
    const featheredShape =
      operation.featherRadiusPx > 0 && shapeGeometry.bounds
        ? featherSelectionMask(shapeMask, shapeGeometry.bounds, operation.featherRadiusPx)
        : shapeMask;
    mask =
      operation.mode === 'new' || !operation.baseMask
        ? featheredShape
        : combineMasks(operation.baseMask, featheredShape, operation.mode);
  } else if (operation.kind === 'feather-current') {
    mask = featherSelectionMask(operation.sourceMask, operation.sourceBounds, operation.radiusPx);
  } else {
    assertLayerAlphaSourceSize(operation, operation.source);
    mask = normalizeLayerAlphaMask(operation.source);
  }

  const geometry = resolveSelectionGeometryFromMask(mask);
  return {
    mask,
    hasSelection: geometry.hasSelection,
    path: geometry.selectionPath,
    bounds: geometry.bounds,
  };
}

class WorkerSelectionMaskOperationAdapter implements SelectionMaskOperationAdapter {
  private worker: Worker | null = null;
  private rejectPending: ((reason: unknown) => void) | null = null;

  run(operation: SelectionMaskOperation, requestId: number): Promise<SelectionMaskOperationResult> {
    if (typeof Worker === 'undefined') {
      if (import.meta.env.MODE === 'test') {
        return Promise.resolve().then(() => runOperationLocally(operation));
      }
      return Promise.reject(new Error('Selection feather Worker is unavailable'));
    }

    if (this.worker) {
      throw new Error('Selection mask Worker is already active');
    }
    const worker = new Worker(new URL('../workers/selectionFeather.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker = worker;

    return new Promise<SelectionMaskOperationResult>((resolve, reject) => {
      this.rejectPending = reject;
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        if (this.worker !== worker) return;
        this.worker = null;
        this.rejectPending = null;
        worker.terminate();
        const payload = event.data;
        if (payload.requestId !== requestId) {
          reject(new Error(`Selection mask operation stale response requestId=${requestId}`));
          return;
        }
        if (payload.type === 'selection_mask_operation_error') {
          reject(new Error(payload.reason));
          return;
        }
        resolve({
          mask: new ImageData(new Uint8ClampedArray(payload.buffer), payload.width, payload.height),
          hasSelection: payload.hasSelection,
          path: payload.path,
          bounds: payload.bounds,
        });
      };
      worker.onerror = (event) => {
        if (this.worker !== worker) return;
        this.worker = null;
        this.rejectPending = null;
        worker.terminate();
        reject(new Error(event.message || 'Selection mask Worker failed'));
      };

      let payload: WorkerOperation;
      const transfer: Transferable[] = [];
      if (operation.kind === 'commit-shape') {
        const baseMask = operation.baseMask ? cloneImageDataPayload(operation.baseMask) : null;
        if (baseMask) transfer.push(baseMask.buffer);
        payload = { ...operation, baseMask };
      } else if (operation.kind === 'feather-current') {
        const sourceMask = cloneImageDataPayload(operation.sourceMask);
        transfer.push(sourceMask.buffer);
        payload = { ...operation, sourceMask };
      } else {
        // The source is an exclusive readback/getImageData result, so transfer
        // its buffer instead of cloning a second full-canvas allocation.
        const source = {
          width: operation.source.width,
          height: operation.source.height,
          buffer: operation.source.data.buffer as ArrayBuffer,
        };
        transfer.push(source.buffer);
        payload = { ...operation, source };
      }
      worker.postMessage(
        { type: 'run_selection_mask_operation', requestId, operation: payload },
        transfer
      );
    });
  }

  terminate(reason: string): void {
    const worker = this.worker;
    const reject = this.rejectPending;
    this.worker = null;
    this.rejectPending = null;
    worker?.terminate();
    reject?.(new Error(`Selection mask operation cancelled: ${reason}`));
  }
}

let adapter: SelectionMaskOperationAdapter = new WorkerSelectionMaskOperationAdapter();
let activeRequestId: number | null = null;
let cancelActivePromise: ((error: Error) => void) | null = null;

export function setSelectionMaskOperationAdapterForTests(
  nextAdapter: SelectionMaskOperationAdapter | null
): void {
  cancelActiveSelectionMaskOperation('adapter-reset');
  adapter = nextAdapter ?? new WorkerSelectionMaskOperationAdapter();
}

export function cancelActiveSelectionMaskOperation(reason: string): void {
  if (activeRequestId === null) return;
  adapter.terminate(reason);
  cancelActivePromise?.(new Error(`Selection mask operation cancelled: ${reason}`));
  activeRequestId = null;
  cancelActivePromise = null;
}

export async function runSelectionMaskOperation(
  operation: SelectionMaskOperation,
  requestId: number
): Promise<SelectionMaskOperationResult> {
  if (activeRequestId !== null) {
    cancelActiveSelectionMaskOperation('superseded');
  }
  activeRequestId = requestId;

  const cancelled = new Promise<never>((_resolve, reject) => {
    cancelActivePromise = reject;
  });

  try {
    const result = await Promise.race([adapter.run(operation, requestId), cancelled]);
    if (activeRequestId !== requestId) {
      throw new Error(`Selection mask operation stale requestId=${requestId}`);
    }
    return result;
  } catch (error) {
    const context =
      operation.kind === 'commit-shape'
        ? `kind=${operation.kind} requestId=${requestId} size=${operation.documentWidth}x${operation.documentHeight} radius=${operation.featherRadiusPx}`
        : operation.kind === 'feather-current'
          ? `kind=${operation.kind} requestId=${requestId} size=${operation.sourceMask.width}x${operation.sourceMask.height} radius=${operation.radiusPx}`
          : `kind=${operation.kind} requestId=${requestId} size=${operation.source.width}x${operation.source.height} document=${operation.documentWidth}x${operation.documentHeight}`;
    throw new Error(`Selection mask operation failed (${context}): ${String(error)}`);
  } finally {
    if (activeRequestId === requestId) {
      activeRequestId = null;
      cancelActivePromise = null;
    }
  }
}
