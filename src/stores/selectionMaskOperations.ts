import type { SelectionBounds, SelectionMode, SelectionPoint } from './selection';
import { analyzeLayerAlphaMask } from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import {
  buildCompactSelectionMaskFromImageData,
  buildSelectionGpuR8FromCompactMask,
  createLazySelectionImageData,
  getCompactSelectionMaskFromImageData,
  type CompactSelectionMask,
} from './compactSelectionMask';
import type { SelectionGpuR8Upload } from './selectionGpuMaskPayload';
import {
  isSelectionMaskOperationCancelled,
  PersistentSelectionMaskWorkerClient,
  SelectionMaskOperationCancelledError,
} from './selectionMaskWorkerClient';
import {
  rasterizePathToLocalAlpha,
  rasterizePathToLocalAlphaCpu,
  SelectionMaskWorkerKernel,
} from '@/workers/selectionMaskWorkerKernel';

export { isSelectionMaskOperationCancelled, SelectionMaskOperationCancelledError };

export type SelectionMaskOperation =
  | {
      kind: 'commit-shape';
      path: SelectionPoint[];
      mode: SelectionMode;
      featherRadiusPx: number;
      baseMask: ImageData | null;
      baseBounds: SelectionBounds | null;
      baseRevision?: number | null;
      skipPathTrace?: boolean;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: ImageData;
      sourceBounds: SelectionBounds;
      sourceRevision?: number | null;
      radiusPx: number;
    }
  | {
      kind: 'replace-from-layer-alpha';
      source: ImageData;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'outline-from-mask';
      source: ImageData;
    };

export type SelectionMaskOperationResult = {
  mask: ImageData;
  compactMask?: CompactSelectionMask | null;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
  gpuMaskR8?: SelectionGpuR8Upload | null;
  maskRevision?: number | null;
  outlineReady?: Promise<MarchingAntsOutline | null>;
  outline?: MarchingAntsOutline | null;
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
  prewarm?: () => void;
  invalidateMirrorRef?: () => void;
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

const localFallbackKernel = new SelectionMaskWorkerKernel();

function runOperationLocally(operation: SelectionMaskOperation): SelectionMaskOperationResult {
  if (operation.kind === 'outline-from-mask') {
    const { hasSelection, bounds, outline } = runOutlineLocally(operation.source);
    return {
      mask: new ImageData(1, 1),
      hasSelection,
      path: [],
      bounds,
      outline,
    };
  }

  if (operation.kind === 'commit-shape') {
    const shapePatch =
      import.meta.env.MODE === 'test'
        ? rasterizePathToLocalAlphaCpu(
            operation.path,
            operation.documentWidth,
            operation.documentHeight
          )
        : rasterizePathToLocalAlpha(
            operation.path,
            operation.documentWidth,
            operation.documentHeight
          );
    const baseCompact =
      operation.mode === 'new' || !operation.baseMask
        ? null
        : getCompactSelectionMaskFromImageData(operation.baseMask);
    const result = localFallbackKernel.commitShape({
      shapePatch,
      mode: operation.mode,
      featherRadiusPx: operation.featherRadiusPx,
      baseMask: baseCompact ? null : operation.baseMask,
      baseCompactMask: baseCompact,
      baseBounds: operation.baseBounds,
      skipPathTrace: operation.skipPathTrace,
      documentWidth: operation.documentWidth,
      documentHeight: operation.documentHeight,
    });
    return {
      mask: result.mask,
      compactMask: result.compactMask,
      hasSelection: result.bounds !== null,
      path: operation.skipPathTrace ? [] : result.path,
      bounds: result.bounds,
      gpuMaskR8: result.gpuMaskR8,
    };
  }

  if (operation.kind === 'feather-current') {
    const sourceCompact = getCompactSelectionMaskFromImageData(operation.sourceMask);
    const result = localFallbackKernel.featherCurrent({
      sourceMask: sourceCompact ? null : operation.sourceMask,
      sourceCompactMask: sourceCompact,
      sourceBounds: operation.sourceBounds,
      radiusPx: operation.radiusPx,
      documentWidth: operation.sourceMask.width,
      documentHeight: operation.sourceMask.height,
    });
    return {
      mask: result.mask,
      compactMask: result.compactMask,
      hasSelection: result.bounds !== null,
      path: result.path,
      bounds: result.bounds,
      gpuMaskR8: result.gpuMaskR8,
    };
  }

  assertLayerAlphaSourceSize(operation, operation.source);
  const mask = operation.source;
  const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
  const compactMask = buildCompactSelectionMaskFromImageData(mask, analysis.bounds);
  const outline =
    analysis.bounds && analysis.thresholdPixelCount > 0
      ? generateMarchingAntsOutline(analysis.threshold, mask.width, analysis.bounds)
      : null;
  return {
    mask: createLazySelectionImageData(compactMask),
    compactMask,
    hasSelection: analysis.bounds !== null,
    path: [],
    bounds: analysis.bounds,
    gpuMaskR8: buildSelectionGpuR8FromCompactMask(compactMask),
    outlineReady: Promise.resolve(outline),
  };
}

function createDefaultAdapter(): SelectionMaskOperationAdapter {
  return new PersistentSelectionMaskWorkerClient({
    runLocalFallback: runOperationLocally,
  });
}

let adapter: SelectionMaskOperationAdapter = createDefaultAdapter();
let activeRequestId: number | null = null;
let cancelActivePromise: ((error: Error) => void) | null = null;

export function prewarmSelectionMaskWorker(): void {
  adapter.prewarm?.();
}

export function clearSelectionMaskWorkerMirrorRef(): void {
  adapter.invalidateMirrorRef?.();
}

export function setSelectionMaskOperationAdapterForTests(
  nextAdapter: SelectionMaskOperationAdapter | null
): void {
  cancelActiveSelectionMaskOperation('adapter-reset');
  adapter.terminate('adapter-reset');
  adapter = nextAdapter ?? createDefaultAdapter();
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
