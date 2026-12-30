import {
  analyzeLayerAlphaMask,
  MARCHING_ANTS_ALPHA_THRESHOLD,
  type AlphaMaskBounds,
} from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import { packSelectionGpuR8ForTransfer } from '@/stores/selectionGpuMaskPayload';
import {
  buildCompactSelectionMaskFromImageData,
  buildSelectionGpuR8FromCompactMask,
  packCompactSelectionMaskForTransfer,
  unpackCompactSelectionMaskFromTransfer,
  type CompactSelectionMask,
  type CompactSelectionMaskTransferPayload,
} from '@/stores/compactSelectionMask';
import { rasterizePathToLocalAlpha, SelectionMaskWorkerKernel } from './selectionMaskWorkerKernel';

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
      baseCompactMask?: CompactSelectionMaskTransferPayload | null;
      baseBounds: SelectionBounds | null;
      baseRevision?: number | null;
      skipPathTrace?: boolean;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: MaskPayload | null;
      sourceCompactMask?: CompactSelectionMaskTransferPayload | null;
      sourceBounds: SelectionBounds;
      sourceRevision?: number | null;
      radiusPx: number;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'replace-from-layer-alpha';
      source: MaskPayload;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'outline-from-mask';
      source: MaskPayload | null;
      sourceCompactMask?: CompactSelectionMaskTransferPayload | null;
    };

type WorkerRequest = {
  type: 'run_selection_mask_operation';
  requestId: number;
  operation: WorkerOperation;
};

function maskFromPayload(payload: MaskPayload): ImageData {
  return new ImageData(new Uint8ClampedArray(payload.buffer), payload.width, payload.height);
}

function runOutlineGeneration(
  width: number,
  analysis: { bounds: AlphaMaskBounds | null; threshold: Uint8Array; thresholdPixelCount: number }
): MarchingAntsOutline | null {
  if (!analysis.bounds || analysis.thresholdPixelCount === 0) return null;
  return generateMarchingAntsOutline(analysis.threshold, width, analysis.bounds);
}

function runOutlineFromCompactMask(compact: CompactSelectionMask): {
  bounds: SelectionBounds | null;
  outline: MarchingAntsOutline | null;
} {
  const b = compact.bounds;
  if (!b || b.width <= 0 || b.height <= 0) {
    return { bounds: null, outline: null };
  }
  const threshold = new Uint8Array(b.width * b.height);
  let thresholdPixelCount = 0;
  if (compact.isFullCanvasSolid) {
    threshold.fill(1);
    thresholdPixelCount = threshold.length;
  } else {
    for (let i = 0; i < compact.alpha.length; i += 1) {
      if ((compact.alpha[i] ?? 0) > MARCHING_ANTS_ALPHA_THRESHOLD) {
        threshold[i] = 1;
        thresholdPixelCount += 1;
      }
    }
  }
  if (thresholdPixelCount === 0) {
    return { bounds: b, outline: null };
  }
  const localOutline = generateMarchingAntsOutline(threshold, b.width, {
    x: 0,
    y: 0,
    width: b.width,
    height: b.height,
  });
  if (!localOutline || (b.x === 0 && b.y === 0)) {
    return { bounds: b, outline: localOutline };
  }
  const translated: MarchingAntsOutline = {
    ...localOutline,
    lods: localOutline.lods.map((lod) => ({
      ...lod,
      contours: lod.contours.map((contour) =>
        contour.map((pt) => ({ ...pt, x: pt.x + b.x, y: pt.y + b.y }))
      ),
    })),
  };
  return { bounds: b, outline: translated };
}

const kernel = new SelectionMaskWorkerKernel();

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
      const prepStartedAt = performance.now();
      const mask = maskFromPayload(operation.source);
      const analysis = analyzeLayerAlphaMask(mask, { normalize: true });
      const compact = buildCompactSelectionMaskFromImageData(mask, analysis.bounds);
      const mirrorRevision = kernel.seedMirrorFromCompactMask(compact);
      const gpuMaskR8 = packSelectionGpuR8ForTransfer(buildSelectionGpuR8FromCompactMask(compact));
      const compactTransfer = packCompactSelectionMaskForTransfer(compact, { clone: true });
      const prepMs = performance.now() - prepStartedAt;
      const transfer: Transferable[] = [compactTransfer.buffer];
      if (gpuMaskR8) transfer.push(gpuMaskR8.buffer);
      workerScope.postMessage(
        {
          type: 'selection_mask_operation_mask_ready',
          requestId,
          compactMask: compactTransfer,
          hasSelection: analysis.bounds !== null,
          bounds: analysis.bounds,
          gpuMaskR8,
          mirrorRevision,
          metrics: {
            prepMs,
            selectedPixelCount: analysis.selectedPixelCount,
            thresholdPixelCount: analysis.thresholdPixelCount,
          },
        },
        transfer
      );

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
      try {
        if (operation.sourceCompactMask) {
          const compact = unpackCompactSelectionMaskFromTransfer(operation.sourceCompactMask);
          const { bounds, outline } = runOutlineFromCompactMask(compact);
          workerScope.postMessage({
            type: 'selection_mask_operation_outline_ready',
            requestId,
            outline,
            hasSelection: bounds !== null,
            bounds,
          });
          return;
        }
        const mask = maskFromPayload(operation.source!);
        const analysis = analyzeLayerAlphaMask(mask, { normalize: false });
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

    const result =
      operation.kind === 'commit-shape'
        ? kernel.commitShape({
            shapePatch: rasterizePathToLocalAlpha(
              operation.path,
              operation.documentWidth,
              operation.documentHeight
            ),
            mode: operation.mode,
            featherRadiusPx: operation.featherRadiusPx,
            baseMask: operation.baseMask ? maskFromPayload(operation.baseMask) : null,
            baseCompactMask: operation.baseCompactMask
              ? unpackCompactSelectionMaskFromTransfer(operation.baseCompactMask)
              : null,
            baseBounds: operation.baseBounds,
            baseRevision: operation.baseRevision,
            skipPathTrace: operation.skipPathTrace,
            documentWidth: operation.documentWidth,
            documentHeight: operation.documentHeight,
          })
        : kernel.featherCurrent({
            sourceMask: operation.sourceMask ? maskFromPayload(operation.sourceMask) : null,
            sourceCompactMask: operation.sourceCompactMask
              ? unpackCompactSelectionMaskFromTransfer(operation.sourceCompactMask)
              : null,
            sourceBounds: operation.sourceBounds,
            sourceRevision: operation.sourceRevision,
            radiusPx: operation.radiusPx,
            documentWidth: operation.documentWidth,
            documentHeight: operation.documentHeight,
          });

    const compactTransfer = packCompactSelectionMaskForTransfer(result.compactMask, {
      clone: true,
    });
    const gpuMaskR8 = packSelectionGpuR8ForTransfer(result.gpuMaskR8);
    const transfer: Transferable[] = [compactTransfer.buffer];
    if (gpuMaskR8) transfer.push(gpuMaskR8.buffer);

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
        compactMask: compactTransfer,
        hasSelection: result.bounds !== null,
        path: result.path,
        bounds: result.bounds,
        gpuMaskR8,
        mirrorRevision: result.mirrorRevision,
      },
      transfer
    );
  } catch (error) {
    workerScope.postMessage({
      type: 'selection_mask_operation_error',
      requestId,
      reason: String(error),
    });
  }
};
