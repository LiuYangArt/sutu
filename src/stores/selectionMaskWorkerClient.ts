import type { SelectionBounds, SelectionPoint } from './selection';
import type { MarchingAntsOutline } from '@/utils/marchingAntsLod';
import {
  unpackSelectionGpuR8FromTransfer,
  type SelectionGpuR8TransferPayload,
} from './selectionGpuMaskPayload';
import {
  buildCompactSelectionMaskFromImageData,
  createLazySelectionImageData,
  getCompactSelectionMaskFromImageData,
  packCompactSelectionMaskForTransfer,
  unpackCompactSelectionMaskFromTransfer,
  type CompactSelectionMask,
  type CompactSelectionMaskTransferPayload,
} from './compactSelectionMask';
import type {
  SelectionMaskOperation,
  SelectionMaskOperationAdapter,
  SelectionMaskOperationResult,
} from './selectionMaskOperations';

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

type MaskTransferPayload = { width: number; height: number; buffer: ArrayBuffer };

type WorkerOperationPayload =
  | (Omit<Extract<SelectionMaskOperation, { kind: 'commit-shape' }>, 'baseMask'> & {
      baseMask: MaskTransferPayload | null;
      baseCompactMask?: CompactSelectionMaskTransferPayload | null;
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'feather-current' }>, 'sourceMask'> & {
      sourceMask: MaskTransferPayload | null;
      sourceCompactMask?: CompactSelectionMaskTransferPayload | null;
      documentWidth: number;
      documentHeight: number;
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'replace-from-layer-alpha' }>, 'source'> & {
      source: MaskTransferPayload;
    })
  | (Omit<Extract<SelectionMaskOperation, { kind: 'outline-from-mask' }>, 'source'> & {
      source: MaskTransferPayload | null;
      sourceCompactMask?: CompactSelectionMaskTransferPayload | null;
    });

type WorkerResponseMessage =
  | {
      type: 'selection_mask_operation_done';
      requestId: number;
      width?: number;
      height?: number;
      buffer?: ArrayBuffer;
      compactMask?: CompactSelectionMaskTransferPayload | null;
      hasSelection: boolean;
      path: SelectionPoint[][];
      bounds: SelectionBounds | null;
      gpuMaskR8?: SelectionGpuR8TransferPayload | null;
      mirrorRevision?: number | null;
    }
  | {
      type: 'selection_mask_operation_mask_ready';
      requestId: number;
      width?: number;
      height?: number;
      buffer?: ArrayBuffer;
      compactMask?: CompactSelectionMaskTransferPayload | null;
      hasSelection: boolean;
      bounds: SelectionBounds | null;
      gpuMaskR8?: SelectionGpuR8TransferPayload | null;
      mirrorRevision?: number | null;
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

interface ActiveWorkerRequest {
  requestId: number;
  kind: SelectionMaskOperation['kind'];
  phase: 'phaseA' | 'phaseB';
  resolve: (result: SelectionMaskOperationResult) => void;
  reject: (reason: unknown) => void;
  outlineResolve: ((outline: MarchingAntsOutline | null) => void) | null;
  outlineReject: ((reason: unknown) => void) | null;
  outlineReady: Promise<MarchingAntsOutline | null>;
}

export interface PersistentSelectionMaskWorkerClientOptions {
  createWorker?: () => Worker;
  runLocalFallback?: (operation: SelectionMaskOperation) => SelectionMaskOperationResult;
}

function cloneImageDataPayload(mask: ImageData): MaskTransferPayload {
  const data = new Uint8ClampedArray(mask.data);
  return { width: mask.width, height: mask.height, buffer: data.buffer };
}

function cloneCompactMaskPayload(
  compact: CompactSelectionMask
): CompactSelectionMaskTransferPayload {
  const copy = new Uint8Array(compact.alpha);
  return packCompactSelectionMaskForTransfer({
    ...compact,
    alpha: copy,
  });
}

function decodeWorkerMaskResponse(payload: {
  compactMask?: CompactSelectionMaskTransferPayload | null;
  width?: number;
  height?: number;
  buffer?: ArrayBuffer;
  bounds: SelectionBounds | null;
}): { mask: ImageData; compactMask: CompactSelectionMask | null } {
  if (payload.compactMask) {
    const compactMask = unpackCompactSelectionMaskFromTransfer(payload.compactMask);
    return {
      mask: createLazySelectionImageData(compactMask),
      compactMask,
    };
  }
  const mask = new ImageData(
    new Uint8ClampedArray(payload.buffer!),
    payload.width!,
    payload.height!
  );
  return {
    mask,
    compactMask: buildCompactSelectionMaskFromImageData(mask, payload.bounds),
  };
}

function defaultCreateWorker(): Worker {
  return new Worker(new URL('../workers/selectionFeather.worker.ts', import.meta.url), {
    type: 'module',
  });
}

export class PersistentSelectionMaskWorkerClient implements SelectionMaskOperationAdapter {
  private worker: Worker | null = null;
  private activeRequest: ActiveWorkerRequest | null = null;
  private lastWorkerRequestId = 0;
  private mirroredMaskRef: ImageData | null = null;
  private mirroredRevision: number | null = null;
  private readonly createWorkerFn: () => Worker;
  private readonly runLocalFallback?: (
    operation: SelectionMaskOperation
  ) => SelectionMaskOperationResult;

  constructor(options?: PersistentSelectionMaskWorkerClientOptions) {
    this.createWorkerFn = options?.createWorker ?? defaultCreateWorker;
    this.runLocalFallback = options?.runLocalFallback;
  }

  prewarm(): void {
    if (typeof Worker === 'undefined' && this.createWorkerFn === defaultCreateWorker) {
      return;
    }
    this.ensureWorker();
  }

  invalidateMirrorRef(): void {
    this.mirroredMaskRef = null;
    this.mirroredRevision = null;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorkerFn();
    this.worker = worker;
    this.mirroredMaskRef = null;
    this.mirroredRevision = null;

    worker.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      if (this.worker !== worker) return;
      this.handleWorkerMessage(event.data);
    };

    worker.onerror = (event: ErrorEvent) => {
      if (this.worker !== worker) return;
      const error = new Error(event.message || 'Selection mask Worker failed');
      const active = this.activeRequest;
      this.activeRequest = null;
      this.destroyWorkerInstance();
      if (!active) return;
      if (active.phase === 'phaseA') {
        active.reject(error);
      } else {
        active.outlineReject?.(error);
      }
    };

    return worker;
  }

  private destroyWorkerInstance(): void {
    const worker = this.worker;
    this.worker = null;
    this.mirroredMaskRef = null;
    this.mirroredRevision = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
  }

  private handleWorkerMessage(payload: WorkerResponseMessage): void {
    const active = this.activeRequest;
    // Ignore stale messages from superseded or previously finished Phase B outlines.
    if (!active || payload.requestId !== active.requestId) {
      return;
    }

    if (payload.type === 'selection_mask_operation_done') {
      this.activeRequest = null;
      const { mask, compactMask } = decodeWorkerMaskResponse(payload);
      const mirrorRevision = payload.mirrorRevision ?? null;
      this.mirroredMaskRef = payload.hasSelection ? mask : null;
      this.mirroredRevision = payload.hasSelection ? mirrorRevision : null;
      active.resolve({
        mask,
        compactMask: payload.hasSelection ? compactMask : null,
        hasSelection: payload.hasSelection,
        path: payload.path,
        bounds: payload.bounds,
        gpuMaskR8: unpackSelectionGpuR8FromTransfer(payload.gpuMaskR8),
        maskRevision: payload.hasSelection ? mirrorRevision : null,
      });
      return;
    }

    if (payload.type === 'selection_mask_operation_mask_ready') {
      active.phase = 'phaseB';
      const { mask, compactMask } = decodeWorkerMaskResponse(payload);
      const mirrorRevision = payload.mirrorRevision ?? null;
      this.mirroredMaskRef = payload.hasSelection ? mask : null;
      this.mirroredRevision = payload.hasSelection ? mirrorRevision : null;
      active.resolve({
        mask,
        compactMask: payload.hasSelection ? compactMask : null,
        hasSelection: payload.hasSelection,
        path: [],
        bounds: payload.bounds,
        gpuMaskR8: unpackSelectionGpuR8FromTransfer(payload.gpuMaskR8),
        maskRevision: payload.hasSelection ? mirrorRevision : null,
        outlineReady: active.outlineReady,
        metrics: payload.metrics,
      });
      return;
    }

    if (payload.type === 'selection_mask_operation_outline_ready') {
      this.activeRequest = null;
      if (active.kind === 'outline-from-mask') {
        active.resolve({
          mask: new ImageData(1, 1),
          hasSelection: payload.outline !== null,
          path: [],
          bounds: null,
          outline: payload.outline,
        });
      } else {
        active.outlineResolve?.(payload.outline);
      }
      return;
    }

    if (payload.type === 'selection_mask_operation_outline_error') {
      this.activeRequest = null;
      const err = new Error(payload.reason);
      if (active.kind === 'outline-from-mask') {
        active.reject(err);
      } else {
        active.outlineReject?.(err);
      }
      return;
    }

    // selection_mask_operation_error
    this.activeRequest = null;
    const err = new Error(payload.reason);
    if (active.phase === 'phaseA') {
      active.reject(err);
    } else {
      active.outlineReject?.(err);
    }
  }

  private canReuseWorkerMirror(
    mask: ImageData | null,
    revision: number | null | undefined
  ): boolean {
    return (
      this.worker !== null &&
      mask !== null &&
      typeof revision === 'number' &&
      this.mirroredRevision === revision &&
      this.mirroredMaskRef === mask
    );
  }

  run(operation: SelectionMaskOperation, requestId: number): Promise<SelectionMaskOperationResult> {
    if (typeof Worker === 'undefined' && this.createWorkerFn === defaultCreateWorker) {
      if (import.meta.env.MODE === 'test' && this.runLocalFallback) {
        return Promise.resolve().then(() => this.runLocalFallback!(operation));
      }
      return Promise.reject(new Error('Selection feather Worker is unavailable'));
    }

    if (this.activeRequest) {
      this.terminate('superseded');
    }

    const worker = this.ensureWorker();
    const workerRequestId = Math.max(requestId, this.lastWorkerRequestId + 1);
    this.lastWorkerRequestId = workerRequestId;

    return new Promise<SelectionMaskOperationResult>((resolve, reject) => {
      let outlineResolve: ((outline: MarchingAntsOutline | null) => void) | null = null;
      let outlineReject: ((reason: unknown) => void) | null = null;
      const outlineReady = new Promise<MarchingAntsOutline | null>((res, rej) => {
        outlineResolve = res;
        outlineReject = rej;
      });
      // Prevent unhandled rejection warnings when callers ignore outlineReady on cancelled Phase B.
      outlineReady.catch(() => undefined);

      this.activeRequest = {
        requestId: workerRequestId,
        kind: operation.kind,
        phase: 'phaseA',
        resolve,
        reject,
        outlineResolve,
        outlineReject,
        outlineReady,
      };

      let payload: WorkerOperationPayload;
      const transfer: Transferable[] = [];
      if (operation.kind === 'commit-shape') {
        const useMirror =
          operation.mode !== 'new' &&
          this.canReuseWorkerMirror(operation.baseMask, operation.baseRevision);
        const embeddedCompact =
          operation.mode === 'new' || !operation.baseMask || useMirror
            ? null
            : getCompactSelectionMaskFromImageData(operation.baseMask);
        const baseCompactMask = embeddedCompact ? cloneCompactMaskPayload(embeddedCompact) : null;
        const baseMask =
          operation.mode === 'new' || !operation.baseMask || useMirror || baseCompactMask
            ? null
            : cloneImageDataPayload(operation.baseMask);
        if (baseCompactMask) transfer.push(baseCompactMask.buffer);
        if (baseMask) transfer.push(baseMask.buffer);
        payload = {
          ...operation,
          baseMask,
          baseCompactMask,
          baseRevision: useMirror ? operation.baseRevision : null,
        };
      } else if (operation.kind === 'feather-current') {
        const useMirror = this.canReuseWorkerMirror(operation.sourceMask, operation.sourceRevision);
        const embeddedCompact = useMirror
          ? null
          : getCompactSelectionMaskFromImageData(operation.sourceMask);
        const sourceCompactMask = embeddedCompact ? cloneCompactMaskPayload(embeddedCompact) : null;
        const sourceMask =
          useMirror || sourceCompactMask ? null : cloneImageDataPayload(operation.sourceMask);
        if (sourceCompactMask) transfer.push(sourceCompactMask.buffer);
        if (sourceMask) transfer.push(sourceMask.buffer);
        payload = {
          ...operation,
          sourceMask,
          sourceCompactMask,
          sourceRevision: useMirror ? operation.sourceRevision : null,
          documentWidth: operation.sourceMask.width,
          documentHeight: operation.sourceMask.height,
        };
      } else if (operation.kind === 'outline-from-mask') {
        const embeddedCompact = getCompactSelectionMaskFromImageData(operation.source);
        if (embeddedCompact) {
          const sourceCompactMask = cloneCompactMaskPayload(embeddedCompact);
          transfer.push(sourceCompactMask.buffer);
          payload = { ...operation, source: null, sourceCompactMask };
        } else {
          const source = cloneImageDataPayload(operation.source);
          transfer.push(source.buffer);
          payload = { ...operation, source };
        }
      } else {
        const source: MaskTransferPayload = {
          width: operation.source.width,
          height: operation.source.height,
          buffer: operation.source.data.buffer as ArrayBuffer,
        };
        transfer.push(source.buffer);
        payload = { ...operation, source };
      }

      worker.postMessage(
        { type: 'run_selection_mask_operation', requestId: workerRequestId, operation: payload },
        transfer
      );
    });
  }

  terminate(reason: string): void {
    const active = this.activeRequest;
    this.activeRequest = null;

    if (reason === 'adapter-reset') {
      this.destroyWorkerInstance();
    } else if (active) {
      if (active.phase === 'phaseB' && reason === 'superseded') {
        // Keep the persistent worker alive when superseding background Phase B outline work.
        // The next request queues via postMessage and stale Phase B responses are ignored by requestId.
      } else {
        // Preempt heavy Phase A work (or explicit cancel/deselect while busy) by recreating worker.
        this.destroyWorkerInstance();
      }
    }

    if (!active) return;
    const cancelError = new SelectionMaskOperationCancelledError(reason);
    if (active.phase === 'phaseA') {
      active.reject(cancelError);
    } else {
      active.outlineReject?.(cancelError);
    }
  }
}
