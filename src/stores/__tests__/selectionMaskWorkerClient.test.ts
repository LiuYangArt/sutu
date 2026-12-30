import { describe, expect, it } from 'vitest';
import { PersistentSelectionMaskWorkerClient } from '../selectionMaskWorkerClient';
import { isSelectionMaskOperationCancelled } from '../selectionMaskOperations';
import {
  extractLocalAlphaPatchFromRgba,
  SelectionMaskWorkerKernel,
  traceAlphaPlaneBounded,
} from '@/workers/selectionMaskWorkerKernel';
import { combineMasks, traceMaskToPaths } from '@/utils/selectionAlgorithms';
import { featherSelectionMask } from '@/utils/selectionFeather';

interface PostedJob {
  message: {
    type: string;
    requestId: number;
    operation: Record<string, unknown>;
  };
  transfer: Transferable[];
}

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: PostedJob[] = [];
  terminated = false;

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({
      message: message as PostedJob['message'],
      transfer: transfer ?? [],
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

function makeRectImageData(
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  alpha = 255
): ImageData {
  const img = new ImageData(width, height);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4;
      img.data[idx] = 255;
      img.data[idx + 1] = 255;
      img.data[idx + 2] = 255;
      img.data[idx + 3] = alpha;
    }
  }
  return img;
}

function makeRectPatch(x0: number, y0: number, x1: number, y1: number, alpha = 255) {
  const w = x1 - x0;
  const h = y1 - y0;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 255;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = alpha;
  }
  return extractLocalAlphaPatchFromRgba(rgba, x0, y0, w, h);
}

describe('PersistentSelectionMaskWorkerClient', () => {
  it('reuses one persistent worker across sequential requests and sends baseMask=null on mirror hit', async () => {
    const workers: FakeWorker[] = [];
    const client = new PersistentSelectionMaskWorkerClient({
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
    });

    const p1 = client.run(
      {
        kind: 'commit-shape',
        path: [
          { x: 4, y: 4 },
          { x: 12, y: 4 },
          { x: 12, y: 12 },
        ],
        mode: 'new',
        featherRadiusPx: 0,
        baseMask: null,
        baseBounds: null,
        skipPathTrace: true,
        documentWidth: 32,
        documentHeight: 32,
      },
      1
    );

    expect(workers).toHaveLength(1);
    const worker = workers[0]!;
    expect(worker.posted).toHaveLength(1);

    const buf1 = new Uint8ClampedArray(32 * 32 * 4).buffer;
    worker.emitMessage({
      type: 'selection_mask_operation_done',
      requestId: worker.posted[0]!.message.requestId,
      width: 32,
      height: 32,
      buffer: buf1,
      hasSelection: true,
      path: [],
      bounds: { x: 4, y: 4, width: 8, height: 8 },
      mirrorRevision: 101,
    });

    const res1 = await p1;
    expect(res1.maskRevision).toBe(101);
    expect(worker.terminated).toBe(false);

    // Second request uses matching baseRevision + mask ref -> 0-byte baseMask transfer!
    const p2 = client.run(
      {
        kind: 'commit-shape',
        path: [
          { x: 8, y: 8 },
          { x: 16, y: 8 },
          { x: 16, y: 16 },
        ],
        mode: 'add',
        featherRadiusPx: 0,
        baseMask: res1.mask,
        baseBounds: res1.bounds,
        baseRevision: res1.maskRevision,
        documentWidth: 32,
        documentHeight: 32,
      },
      2
    );

    expect(workers).toHaveLength(1);
    expect(worker.posted).toHaveLength(2);
    expect(worker.posted[1]!.message.operation.baseMask).toBeNull();
    expect(worker.posted[1]!.message.operation.baseRevision).toBe(101);
    expect(worker.posted[1]!.transfer).toHaveLength(0);

    const buf2 = new Uint8ClampedArray(32 * 32 * 4).buffer;
    worker.emitMessage({
      type: 'selection_mask_operation_done',
      requestId: worker.posted[1]!.message.requestId,
      width: 32,
      height: 32,
      buffer: buf2,
      hasSelection: true,
      path: [],
      bounds: { x: 4, y: 4, width: 12, height: 12 },
      mirrorRevision: 102,
    });

    const res2 = await p2;
    expect(res2.maskRevision).toBe(102);

    // Mirror invalidation (e.g., after invertSelection or applySnapshot) falls back to cloning baseMask.
    client.invalidateMirrorRef();
    const p3 = client.run(
      {
        kind: 'feather-current',
        sourceMask: res2.mask,
        sourceBounds: { x: 4, y: 4, width: 12, height: 12 },
        sourceRevision: res2.maskRevision,
        radiusPx: 4,
      },
      3
    );
    expect(worker.posted[2]!.message.operation.sourceMask).not.toBeNull();
    expect(worker.posted[2]!.transfer).toHaveLength(1);

    worker.emitMessage({
      type: 'selection_mask_operation_done',
      requestId: worker.posted[2]!.message.requestId,
      width: 32,
      height: 32,
      buffer: new Uint8ClampedArray(32 * 32 * 4).buffer,
      hasSelection: true,
      path: [],
      bounds: { x: 1, y: 1, width: 18, height: 18 },
      mirrorRevision: 103,
    });
    await p3;
  });

  it('queues next request on same persistent worker during Phase B outline and safely drops stale responses', async () => {
    const workers: FakeWorker[] = [];
    const client = new PersistentSelectionMaskWorkerClient({
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
    });

    const p1 = client.run(
      {
        kind: 'replace-from-layer-alpha',
        source: makeRectImageData(16, 16, 2, 2, 8, 8),
        documentWidth: 16,
        documentHeight: 16,
      },
      1
    );

    const worker = workers[0]!;
    const req1Id = worker.posted[0]!.message.requestId;
    worker.emitMessage({
      type: 'selection_mask_operation_mask_ready',
      requestId: req1Id,
      width: 16,
      height: 16,
      buffer: new Uint8ClampedArray(16 * 16 * 4).buffer,
      hasSelection: true,
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      mirrorRevision: 1,
      metrics: { prepMs: 1, selectedPixelCount: 36, thresholdPixelCount: 36 },
    });

    const res1 = await p1;
    expect(res1.outlineReady).toBeDefined();
    const outlineError = res1.outlineReady!.catch((err) => err);

    // While Phase B outline is still running, start a new selection op: must NOT throw or terminate worker.
    const p2 = client.run(
      {
        kind: 'commit-shape',
        path: [
          { x: 1, y: 1 },
          { x: 5, y: 1 },
          { x: 5, y: 5 },
        ],
        mode: 'new',
        featherRadiusPx: 0,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      2
    );

    expect(workers).toHaveLength(1);
    expect(worker.terminated).toBe(false);
    expect(isSelectionMaskOperationCancelled(await outlineError)).toBe(true);

    // Stale outline_ready from req1 must be silently dropped without affecting req2.
    worker.emitMessage({
      type: 'selection_mask_operation_outline_ready',
      requestId: req1Id,
      outline: null,
    });

    const req2Id = worker.posted[1]!.message.requestId;
    worker.emitMessage({
      type: 'selection_mask_operation_done',
      requestId: req2Id,
      width: 16,
      height: 16,
      buffer: new Uint8ClampedArray(16 * 16 * 4).buffer,
      hasSelection: true,
      path: [],
      bounds: { x: 1, y: 1, width: 4, height: 4 },
      mirrorRevision: 2,
    });

    const res2 = await p2;
    expect(res2.hasSelection).toBe(true);
    expect(worker.terminated).toBe(false);
  });

  it('terminates and recreates worker on Phase A superseding or worker error', async () => {
    const workers: FakeWorker[] = [];
    const client = new PersistentSelectionMaskWorkerClient({
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
    });

    const p1 = client.run(
      {
        kind: 'commit-shape',
        path: [
          { x: 1, y: 1 },
          { x: 8, y: 1 },
          { x: 8, y: 8 },
        ],
        mode: 'new',
        featherRadiusPx: 50,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      1
    );

    const p2 = client.run(
      {
        kind: 'commit-shape',
        path: [
          { x: 2, y: 2 },
          { x: 6, y: 2 },
          { x: 6, y: 6 },
        ],
        mode: 'new',
        featherRadiusPx: 0,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      2
    );

    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(isSelectionMaskOperationCancelled(await p1.catch((e) => e))).toBe(true);

    // Simulate crash on worker 2 -> terminates and rejects p2, then next op spawns worker 3.
    workers[1]!.emitError('worker OOM');
    await expect(p2).rejects.toThrow(/worker OOM/);
    expect(workers[1]!.terminated).toBe(true);

    client.prewarm();
    expect(workers).toHaveLength(3);
  });
});

describe('SelectionMaskWorkerKernel parity & optimization invariants', () => {
  it('matches combineMasks for new/add/subtract/intersect, skips path trace when requested, and outputs aligned R8', () => {
    const kernel = new SelectionMaskWorkerKernel();
    const docW = 32;
    const docH = 24;

    const patchA = makeRectPatch(4, 4, 14, 12, 255);
    const resNew = kernel.commitShape({
      shapePatch: patchA,
      mode: 'new',
      featherRadiusPx: 0,
      baseMask: null,
      baseBounds: null,
      skipPathTrace: true,
      documentWidth: docW,
      documentHeight: docH,
    });
    expect(resNew.path).toEqual([]);
    expect(resNew.bounds).toEqual({ x: 4, y: 4, width: 10, height: 8 });
    expect(resNew.gpuMaskR8?.bytesPerRow).toBe(256);
    expect(resNew.gpuMaskR8?.bounds).toEqual({ left: 4, top: 4, right: 14, bottom: 12 });

    const expectedA = makeRectImageData(docW, docH, 4, 4, 14, 12, 255);
    expect(Array.from(resNew.mask.data)).toEqual(Array.from(expectedA.data));

    // Add using worker mirror cache hit (baseMask: null, baseRevision: resNew.mirrorRevision)
    const patchB = makeRectPatch(10, 8, 22, 18, 200);
    const resAdd = kernel.commitShape({
      shapePatch: patchB,
      mode: 'add',
      featherRadiusPx: 0,
      baseMask: null,
      baseBounds: resNew.bounds,
      baseRevision: resNew.mirrorRevision,
      skipPathTrace: false,
      documentWidth: docW,
      documentHeight: docH,
    });
    const expectedB = makeRectImageData(docW, docH, 10, 8, 22, 18, 200);
    const expectedAdd = combineMasks(expectedA, expectedB, 'add');
    expect(Array.from(resAdd.mask.data)).toEqual(Array.from(expectedAdd.data));
    expect(resAdd.path).toEqual(traceMaskToPaths(expectedAdd));

    // Subtract using mirror cache hit
    const patchC = makeRectPatch(8, 6, 16, 14, 255);
    const resSub = kernel.commitShape({
      shapePatch: patchC,
      mode: 'subtract',
      featherRadiusPx: 0,
      baseMask: null,
      baseBounds: resAdd.bounds,
      baseRevision: resAdd.mirrorRevision,
      documentWidth: docW,
      documentHeight: docH,
    });
    const expectedC = makeRectImageData(docW, docH, 8, 6, 16, 14, 255);
    const expectedSub = combineMasks(expectedAdd, expectedC, 'subtract');
    expect(Array.from(resSub.mask.data)).toEqual(Array.from(expectedSub.data));

    // Intersect using mirror cache hit
    const patchD = makeRectPatch(12, 10, 24, 20, 255);
    const resInt = kernel.commitShape({
      shapePatch: patchD,
      mode: 'intersect',
      featherRadiusPx: 0,
      baseMask: null,
      baseBounds: resSub.bounds,
      baseRevision: resSub.mirrorRevision,
      documentWidth: docW,
      documentHeight: docH,
    });
    const expectedD = makeRectImageData(docW, docH, 12, 10, 24, 20, 255);
    const expectedInt = combineMasks(expectedSub, expectedD, 'intersect');
    expect(Array.from(resInt.mask.data)).toEqual(Array.from(expectedInt.data));
  });

  it('matches featherSelectionMask pixel-for-pixel and traces identical bounded contours', () => {
    const kernel = new SelectionMaskWorkerKernel();
    const docW = 48;
    const docH = 48;
    const patch = makeRectPatch(16, 14, 30, 28, 255);

    const baseRes = kernel.commitShape({
      shapePatch: patch,
      mode: 'new',
      featherRadiusPx: 0,
      baseMask: null,
      baseBounds: null,
      skipPathTrace: true,
      documentWidth: docW,
      documentHeight: docH,
    });

    const featheredKernel = kernel.featherCurrent({
      sourceMask: null,
      sourceBounds: baseRes.bounds!,
      sourceRevision: baseRes.mirrorRevision,
      radiusPx: 6,
      documentWidth: docW,
      documentHeight: docH,
    });

    const expectedFeathered = featherSelectionMask(baseRes.mask, baseRes.bounds!, 6);
    expect(Array.from(featheredKernel.mask.data)).toEqual(Array.from(expectedFeathered.data));
    expect(featheredKernel.path).toEqual(traceMaskToPaths(expectedFeathered));

    // Verify bounded contour tracing directly against full-canvas traceMaskToPaths
    const alphaPlane = new Uint8Array(docW * docH);
    for (let i = 0; i < docW * docH; i += 1) {
      alphaPlane[i] = expectedFeathered.data[i * 4 + 3] ?? 0;
    }
    expect(traceAlphaPlaneBounded(alphaPlane, docW, featheredKernel.bounds)).toEqual(
      traceMaskToPaths(expectedFeathered)
    );
  });
});
