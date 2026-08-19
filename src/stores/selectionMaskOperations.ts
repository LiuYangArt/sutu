import type { SelectionBounds, SelectionMode, SelectionPoint } from './selection';
import { analyzeLayerAlphaMask, combineMasks } from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import { featherSelectionMask } from '@/utils/selectionFeather';
import { pathToMask, resolveSelectionGeometryFromMask } from './selectionGeometry';

export class SelectionMaskOperationCancelledError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Selection mask operation cancelled: ${reason}`);
    this.name = 'SelectionMaskOperationCancelledError';
    this.reason = reason;
  }
}

export function isSelectionMaskOperationCancelled(error: unknown): boolean {
  return error instanceof SelectionMaskOperationCancelledError;
}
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
    }
  | {
      kind: 'outline-from-mask';
      // Display-only outline rebuild for an exact mask the main thread keeps
      // owning; the adapter clones the buffer for the worker.
      source: ImageData;
    };

export type SelectionMaskOperationResult = {
  mask: ImageData;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
  /**
   * Two-phase layer-alpha operations resolve the main promise as soon as the
   * exact mask is ready; display-only marching ants LODs arrive later through
   * this continuation. Display failures reject this promise only, never the
   * exact-mask phase.
   */
  outlineReady?: Promise<MarchingAntsOutline | null>;
  /** Resolved outline for outline-only operations. */
  outline?: MarchingAntsOutline | null;
  /** Worker-side phase-A metrics for layer-alpha operations. */
  metrics?: {
    prepMs: number;
    selectedPixelCount: number;
    thresholdPixelCount: number;
  };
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
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'outline-from-mask' }>, 'source'> & {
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
      type: 'selection_mask_operation_mask_ready';
      requestId: number;
      width: number;
      height: number;
      buffer: ArrayBuffer;
      hasSelection: boolean;
      bounds: SelectionBounds | null;
      metrics: {
        prepMs: number;
        selectedPixelCount: number;
        thresholdPixelCount: number;
      };
    }
  | {
      type: 'selection_mask_operation_outline_ready';
      requestId: number;
      outline: MarchingAntsOutline | null;
    }
  | {
      type: 'selection_mask_operation_outline_error';
      requestId: number;
      reason: string;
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

function runOutlineLocally(mask: ImageData): {
  hasSelection: boolean;
  bounds: SelectionBounds | null;
  outline: MarchingAntsOutline | null;
} {
  const analysis = analyzeLayerAlphaMask(mask, { normalize: false });
  if (!analysis.bounds || analysis.thresholdPixelCount === 0) {
    return { hasSelection: analysis.bounds !== null, bounds: analysis.bounds, outline: null };
  }
  return {
    hasSelection: true,
    bounds: analysis.bounds,
    outline: generateMarchingAntsOutline(analysis.threshold, mask.width, analysis.bounds),
  };
}

function runOperationLocally(operation: SelectionMaskOperation): SelectionMaskOperationResult {
  if (operation.kind === 'outline-from-mask') {
    const { hasSelection, bounds, outline } = runOutlineLocally(operation.source);
    return {
      // Placeholder: outline-only operations never move the exact mask.
      mask: new ImageData(1, 1),
      hasSelection,
      path: [],
      bounds,
      outline,
    };
  }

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
    // Single-pass prep: normalize in place, exact bounds, threshold bitmap.
    mask = operation.source;
    const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
    const outline =
      analysis.bounds && analysis.thresholdPixelCount > 0
        ? generateMarchingAntsOutline(analysis.threshold, mask.width, analysis.bounds)
        : null;
    return {
      mask,
      hasSelection: analysis.bounds !== null,
      path: [],
      bounds: analysis.bounds,
      outlineReady: Promise.resolve(outline),
    };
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
  private outlineRejectPending: ((reason: unknown) => void) | null = null;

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
      let outlineResolve: ((outline: MarchingAntsOutline | null) => void) | null = null;
      let outlineReject: ((reason: unknown) => void) | null = null;
      const outlineReady = new Promise<MarchingAntsOutline | null>((res, rej) => {
        outlineResolve = res;
        outlineReject = rej;
      });
      let maskPhaseSettled = false;

      const finish = () => {
        if (this.worker !== worker) return;
        this.worker = null;
        this.rejectPending = null;
        this.outlineRejectPending = null;
        worker.terminate();
      };

      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        if (this.worker !== worker) return;
        const payload = event.data;
        if (payload.requestId !== requestId) {
          finish();
          reject(new Error(`Selection mask operation stale response requestId=${requestId}`));
          if (maskPhaseSettled) {
            outlineReject?.(
              new Error(`Selection mask operation stale response requestId=${requestId}`)
            );
          }
          return;
        }
        if (payload.type === 'selection_mask_operation_done') {
          finish();
          resolve({
            mask: new ImageData(
              new Uint8ClampedArray(payload.buffer),
              payload.width,
              payload.height
            ),
            hasSelection: payload.hasSelection,
            path: payload.path,
            bounds: payload.bounds,
          });
          return;
        }
        if (payload.type === 'selection_mask_operation_mask_ready') {
          // Exact mask phase settled; the worker stays alive for the outline.
          maskPhaseSettled = true;
          this.rejectPending = null;
          this.outlineRejectPending = outlineReject;
          resolve({
            mask: new ImageData(
              new Uint8ClampedArray(payload.buffer),
              payload.width,
              payload.height
            ),
            hasSelection: payload.hasSelection,
            path: [],
            bounds: payload.bounds,
            outlineReady,
            metrics: payload.metrics,
          });
          return;
        }
        if (payload.type === 'selection_mask_operation_outline_ready') {
          finish();
          if (operation.kind === 'outline-from-mask') {
            resolve({
              // Placeholder: outline-only operations never move the exact mask.
              mask: new ImageData(1, 1),
              hasSelection: payload.outline !== null,
              path: [],
              bounds: null,
              outline: payload.outline,
            });
          } else {
            outlineResolve?.(payload.outline);
          }
          return;
        }
        if (payload.type === 'selection_mask_operation_outline_error') {
          finish();
          if (operation.kind === 'outline-from-mask') {
            reject(new Error(payload.reason));
          } else {
            outlineReject?.(new Error(payload.reason));
          }
          return;
        }
        // selection_mask_operation_error (mask phase or single-phase)
        finish();
        reject(new Error(payload.reason));
        if (maskPhaseSettled) outlineReject?.(new Error(payload.reason));
      };
      worker.onerror = (event) => {
        if (this.worker !== worker) return;
        finish();
        reject(new Error(event.message || 'Selection mask Worker failed'));
        if (maskPhaseSettled) {
          outlineReject?.(new Error(event.message || 'Selection mask Worker failed'));
        }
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
      } else if (operation.kind === 'outline-from-mask') {
        // The main thread keeps owning its mask; hand the worker a clone.
        const source = cloneImageDataPayload(operation.source);
        transfer.push(source.buffer);
        payload = { ...operation, source };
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
    const outlineReject = this.outlineRejectPending;
    this.worker = null;
    this.rejectPending = null;
    this.outlineRejectPending = null;
    worker?.terminate();
    reject?.(new SelectionMaskOperationCancelledError(reason));
    outlineReject?.(new SelectionMaskOperationCancelledError(reason));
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
  cancelActivePromise?.(new SelectionMaskOperationCancelledError(reason));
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

  let settledWithOutlinePhase = false;
  try {
    const result = await Promise.race([adapter.run(operation, requestId), cancelled]);
    if (activeRequestId !== requestId) {
      throw new Error(`Selection mask operation stale requestId=${requestId}`);
    }
    if (result.outlineReady) {
      // Two-phase operations stay cancellable until the display outline also
      // settles; only then release the active slot.
      settledWithOutlinePhase = true;
      const releaseWhenOutlineSettles = (): void => {
        if (activeRequestId === requestId) {
          activeRequestId = null;
          cancelActivePromise = null;
        }
      };
      void result.outlineReady.then(releaseWhenOutlineSettles, releaseWhenOutlineSettles);
    }
    return result;
  } catch (error) {
    if (isSelectionMaskOperationCancelled(error)) {
      throw error;
    }
    const context =
      operation.kind === 'commit-shape'
        ? `kind=${operation.kind} requestId=${requestId} size=${operation.documentWidth}x${operation.documentHeight} radius=${operation.featherRadiusPx}`
        : operation.kind === 'feather-current'
          ? `kind=${operation.kind} requestId=${requestId} size=${operation.sourceMask.width}x${operation.sourceMask.height} radius=${operation.radiusPx}`
          : operation.kind === 'outline-from-mask'
            ? `kind=${operation.kind} requestId=${requestId} size=${operation.source.width}x${operation.source.height}`
            : `kind=${operation.kind} requestId=${requestId} size=${operation.source.width}x${operation.source.height} document=${operation.documentWidth}x${operation.documentHeight}`;
    throw new Error(`Selection mask operation failed (${context}): ${String(error)}`);
  } finally {
    if (!settledWithOutlinePhase && activeRequestId === requestId) {
      activeRequestId = null;
      cancelActivePromise = null;
    }
  }
}
