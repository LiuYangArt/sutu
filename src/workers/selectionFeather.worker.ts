import { analyzeLayerAlphaMask, type AlphaMaskBounds } from '@/utils/selectionAlgorithms';
import { generateMarchingAntsOutline, type MarchingAntsOutline } from '@/utils/marchingAntsLod';
import {
  buildSelectionGpuR8FromImageData,
  packSelectionGpuR8ForTransfer,
} from '@/stores/selectionGpuMaskPayload';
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
      baseBounds: SelectionBounds | null;
      baseRevision?: number | null;
      skipPathTrace?: boolean;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: MaskPayload | null;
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

function runOutlineGeneration(
  width: number,
  analysis: { bounds: AlphaMaskBounds | null; threshold: Uint8Array; thresholdPixelCount: number }
): MarchingAntsOutline | null {
  if (!analysis.bounds || analysis.thresholdPixelCount === 0) return null;
  return generateMarchingAntsOutline(analysis.threshold, width, analysis.bounds);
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
      const mirrorRevision = kernel.seedMirrorFromImageData(mask, analysis.bounds);
      const gpuMaskR8 = packSelectionGpuR8ForTransfer(
        buildSelectionGpuR8FromImageData(mask, analysis.bounds)
      );
      const prepMs = performance.now() - prepStartedAt;
      const buffer = mask.data.buffer as ArrayBuffer;
      const transfer: Transferable[] = [buffer];
      if (gpuMaskR8) transfer.push(gpuMaskR8.buffer);
      workerScope.postMessage(
        {
          type: 'selection_mask_operation_mask_ready',
          requestId,
          width: mask.width,
          height: mask.height,
          buffer,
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
            baseBounds: operation.baseBounds,
            baseRevision: operation.baseRevision,
            skipPathTrace: operation.skipPathTrace,
            documentWidth: operation.documentWidth,
            documentHeight: operation.documentHeight,
          })
        : kernel.featherCurrent({
            sourceMask: operation.sourceMask ? maskFromPayload(operation.sourceMask) : null,
            sourceBounds: operation.sourceBounds,
            sourceRevision: operation.sourceRevision,
            radiusPx: operation.radiusPx,
            documentWidth: operation.documentWidth,
            documentHeight: operation.documentHeight,
          });

    const buffer = result.mask.data.buffer as ArrayBuffer;
    const gpuMaskR8 = packSelectionGpuR8ForTransfer(result.gpuMaskR8);
    const transfer: Transferable[] = [buffer];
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
        width: result.mask.width,
        height: result.mask.height,
        buffer,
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
