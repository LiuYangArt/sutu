import type { SelectionBounds, SelectionMode, SelectionPoint } from './selection';
import { analyzeLayerAlphaMask, combineMasks } from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import { featherSelectionMask } from '@/utils/selectionFeather';
import { pathToMask, resolveSelectionGeometryFromMask } from './selectionGeometry';
import {
  buildSelectionGpuR8FromImageData,
  type SelectionGpuR8Upload,
} from './selectionGpuMaskPayload';
import {
  isSelectionMaskOperationCancelled,
  PersistentSelectionMaskWorkerClient,
  SelectionMaskOperationCancelledError,
} from './selectionMaskWorkerClient';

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
      gpuMaskR8: buildSelectionGpuR8FromImageData(mask, analysis.bounds),
      outlineReady: Promise.resolve(outline),
    };
  }

  const geometry = resolveSelectionGeometryFromMask(mask);
  return {
    mask,
    hasSelection: geometry.hasSelection,
    path:
      operation.kind === 'commit-shape' && operation.skipPathTrace ? [] : geometry.selectionPath,
    bounds: geometry.bounds,
    gpuMaskR8: buildSelectionGpuR8FromImageData(mask, geometry.bounds),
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
