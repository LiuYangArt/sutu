import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '../selection';
import { useHistoryStore } from '../history';
import {
  cancelActiveSelectionMaskOperation,
  runSelectionMaskOperation,
  setSelectionMaskOperationAdapterForTests,
  type SelectionMaskOperationAdapter,
} from '../selectionMaskOperations';
import { MARCHING_ANTS_ALPHA_THRESHOLD } from '@/utils/selectionAlgorithms';
import { getMarchingAntsLod } from '@/utils/marchingAntsLod';

function makeLayerSource(
  width: number,
  height: number,
  alphaAt: (x: number, y: number) => number,
  rgb: [number, number, number] = [10, 20, 30]
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = rgb[0];
      data[index + 1] = rgb[1];
      data[index + 2] = rgb[2];
      data[index + 3] = alphaAt(x, y);
    }
  }
  return new ImageData(data, width, height);
}

function solidRectSource(width: number, height: number, alpha = 255): ImageData {
  return makeLayerSource(width, height, (x, y) => {
    if (x >= 1 && x <= 2 && y >= 1 && y <= 2) return alpha;
    return 0;
  });
}

function maskAlphaAt(mask: ImageData, x: number, y: number): number {
  return mask.data[(y * mask.width + x) * 4 + 3] ?? 0;
}

function selectionHistoryEntries() {
  return useHistoryStore.getState().undoStack.filter((entry) => entry.type === 'selection');
}

describe('replace-from-layer-alpha operation', () => {
  afterEach(() => {
    cancelActiveSelectionMaskOperation('test-cleanup');
    setSelectionMaskOperationAdapterForTests(null);
  });

  it('keeps per-pixel alpha weights and normalizes RGB in place', async () => {
    const weights = [0, 64, 128, 255];
    const source = makeLayerSource(2, 2, (x, y) => weights[y * 2 + x] ?? 0);

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 2, documentHeight: 2 },
      1
    );

    expect(result.hasSelection).toBe(true);
    expect(weights.map((_, pixel) => result.mask.data[pixel * 4 + 3])).toEqual(weights);
    // RGB is forced to white where alpha > 0 and cleared where alpha === 0.
    expect(result.mask.data[0 * 4 + 0]).toBe(0);
    expect(result.mask.data[1 * 4 + 0]).toBe(255);
    expect(result.mask.data[1 * 4 + 1]).toBe(255);
    expect(result.mask.data[1 * 4 + 2]).toBe(255);
    expect(result.mask.data[3 * 4 + 0]).toBe(255);
  });

  it('preserves every weight of [0, 64, 128, 129, 255] byte-for-byte in the exact mask', async () => {
    const weights = [0, 64, 128, 129, 255];
    const source = makeLayerSource(5, 1, (x) => weights[x] ?? 0);

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 5, documentHeight: 1 },
      11
    );

    expect(result.hasSelection).toBe(true);
    expect(Array.from({ length: 5 }, (_, x) => maskAlphaAt(result.mask, x, 0))).toEqual(weights);
  });

  it('display outline excludes alpha 128 but includes alpha 129', async () => {
    // 128-block on the left, 129-block on the right, both 2x2 so the tiny
    // contour filter never hides them.
    const source = makeLayerSource(8, 2, (x) => {
      if (x < 2) return MARCHING_ANTS_ALPHA_THRESHOLD;
      if (x >= 4 && x < 6) return MARCHING_ANTS_ALPHA_THRESHOLD + 1;
      return 0;
    });

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 8, documentHeight: 2 },
      12
    );

    expect(result.hasSelection).toBe(true);
    // Exact mask keeps both weights.
    expect(maskAlphaAt(result.mask, 0, 0)).toBe(128);
    expect(maskAlphaAt(result.mask, 4, 0)).toBe(129);
    // Exact bounds span the alpha > 0 region.
    expect(result.bounds).toEqual({ x: 0, y: 0, width: 6, height: 2 });

    const outline = await result.outlineReady;
    expect(outline).not.toBeNull();
    const fine = outline ? getMarchingAntsLod(outline, 'fine') : null;
    expect(fine).not.toBeNull();
    const allPoints = fine?.contours.flat() ?? [];
    expect(allPoints.length).toBeGreaterThan(0);
    for (const point of allPoints) {
      // Only the 129 block may produce display contours.
      expect(point.x).toBeGreaterThanOrEqual(4);
      expect(point.x).toBeLessThan(6);
    }
  });

  it('derives bounds from alpha > 0 regardless of RGB garbage', async () => {
    const source = makeLayerSource(4, 4, (x, y) => (x === 2 && y === 1 ? 64 : 0), [200, 100, 50]);

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 4, documentHeight: 4 },
      2
    );

    expect(result.hasSelection).toBe(true);
    expect(result.bounds).toEqual({ x: 2, y: 1, width: 1, height: 1 });
    expect(maskAlphaAt(result.mask, 2, 1)).toBe(64);
  });

  it('display contours only trace alpha > 128 while bounds keep soft pixels', async () => {
    // 2x2 solid block at (1,1)-(2,2) plus one soft stray pixel at (0,0).
    const source = makeLayerSource(4, 4, (x, y) => {
      if (x === 0 && y === 0) return 64;
      if (x >= 1 && x <= 2 && y >= 1 && y <= 2) return 255;
      return 0;
    });

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 4, documentHeight: 4 },
      3
    );

    expect(result.bounds).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    const outline = await result.outlineReady;
    const fine = outline ? getMarchingAntsLod(outline, 'fine') : null;
    expect(fine && fine.contours.length > 0).toBe(true);
    // Marching ants approximate the > 128 region only; the soft stray pixel at
    // (0,0) must not produce its own contour.
    for (const contour of fine?.contours ?? []) {
      for (const point of contour) {
        expect(point.x).toBeGreaterThanOrEqual(1);
        expect(point.y).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('keeps disconnected islands in the mask and traces multiple contours', async () => {
    const source = makeLayerSource(5, 5, (x, y) => {
      if (x <= 1 && y <= 1) return 255;
      if (x >= 3 && y >= 3) return 255;
      return 0;
    });

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 5, documentHeight: 5 },
      4
    );

    expect(result.hasSelection).toBe(true);
    expect(maskAlphaAt(result.mask, 0, 0)).toBe(255);
    expect(maskAlphaAt(result.mask, 4, 4)).toBe(255);
    expect(maskAlphaAt(result.mask, 2, 2)).toBe(0);
    const outline = await result.outlineReady;
    const fine = outline ? getMarchingAntsLod(outline, 'fine') : null;
    expect(fine && fine.contours.length >= 2).toBe(true);
  });

  it('returns an empty result for a fully transparent layer', async () => {
    const source = makeLayerSource(4, 4, () => 0);

    const result = await runSelectionMaskOperation(
      { kind: 'replace-from-layer-alpha', source, documentWidth: 4, documentHeight: 4 },
      5
    );

    expect(result.hasSelection).toBe(false);
    expect(result.path).toEqual([]);
    expect(result.bounds).toBeNull();
    await expect(result.outlineReady ?? Promise.resolve(null)).resolves.toBeNull();
  });

  it('rejects with size context when source size differs from the document', async () => {
    const source = makeLayerSource(2, 2, () => 255);

    await expect(
      runSelectionMaskOperation(
        { kind: 'replace-from-layer-alpha', source, documentWidth: 4, documentHeight: 4 },
        6
      )
    ).rejects.toThrow(/2x2.*document size 4x4/);
  });
});

describe('selection store layer alpha replacement', () => {
  beforeEach(() => {
    useSelectionStore.setState({
      hasSelection: false,
      selectionMask: null,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: null,
      marchingAntsOutline: null,
      showMarchingAnts: true,
    });
    useHistoryStore.getState().clear();
  });

  afterEach(() => {
    cancelActiveSelectionMaskOperation('test-cleanup');
    setSelectionMaskOperationAdapterForTests(null);
    useSelectionStore.getState().deselectAll();
    useHistoryStore.getState().clear();
  });

  async function flushOutlinePhase(): Promise<void> {
    // Local adapter resolves outlineReady on microtasks; let them settle.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  function seedStableSelection(): { mask: ImageData; path: { x: number; y: number }[][] } {
    const mask = solidRectSource(4, 4);
    const path = [
      [
        { x: 1, y: 1 },
        { x: 2, y: 1 },
        { x: 2, y: 2 },
      ],
    ];
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: mask,
      selectionMaskPending: false,
      selectionPath: path,
      bounds: { x: 1, y: 1, width: 2, height: 2 },
    });
    return { mask, path };
  }

  it('begin reserves a request id and keeps the previous selection visible', () => {
    const { mask } = seedStableSelection();
    const stateBefore = useSelectionStore.getState();

    const { requestId, before } = useSelectionStore.getState().beginLayerAlphaSelection();

    const state = useSelectionStore.getState();
    expect(requestId).toBe(stateBefore.selectionMaskBuildId + 1);
    expect(state.selectionMaskBuildId).toBe(requestId);
    expect(state.selectionMaskPending).toBe(true);
    // Previous stable selection stays visible while the replacement runs.
    expect(state.hasSelection).toBe(true);
    expect(state.selectionMask).toBe(mask);
    expect(state.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(before.hasSelection).toBe(true);
    expect(before.selectionMask).toBe(mask);
    expect(before.selectionMaskPending).toBe(false);
  });

  it('commit lands exact mask first, then the display outline without extra history', async () => {
    const revisionBefore = useSelectionStore.getState().revision;
    const { requestId } = useSelectionStore.getState().beginLayerAlphaSelection();

    // Solid 2x2 block (contour source) plus one soft 64-weight pixel.
    const source = makeLayerSource(4, 4, (x, y) => {
      if (x === 0 && y === 0) return 64;
      if (x >= 1 && x <= 2 && y >= 1 && y <= 2) return 255;
      return 0;
    });
    const status = await useSelectionStore
      .getState()
      .commitLayerAlphaSelection(requestId, source, 4, 4);

    const state = useSelectionStore.getState();
    expect(status).toBe('applied');
    expect(state.hasSelection).toBe(true);
    expect(state.selectionMaskPending).toBe(false);
    // Soft weight survives in the durable mask even though ants ignore it.
    expect(state.selectionMask && maskAlphaAt(state.selectionMask, 0, 0)).toBe(64);
    expect(state.bounds).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    // Mask-origin selection: empty semantic path is the legal state.
    expect(state.selectionPath).toEqual([]);
    expect(state.revision).toBeGreaterThan(revisionBefore);
    expect(state.showMarchingAnts).toBe(true);

    // One history entry for the mask commit; the outline phase adds none.
    const entries = selectionHistoryEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry && entry.type === 'selection' && entry.before.hasSelection).toBe(false);

    await flushOutlinePhase();
    const withOutline = useSelectionStore.getState();
    expect(withOutline.marchingAntsOutline).not.toBeNull();
    expect(selectionHistoryEntries()).toHaveLength(1);
  });

  it('stale outline cannot land after a newer request wins', async () => {
    const first = useSelectionStore.getState().beginLayerAlphaSelection();
    const second = useSelectionStore.getState().beginLayerAlphaSelection();
    expect(second.requestId).toBe(first.requestId + 1);
    // Rapid re-click reuses the earliest stable before snapshot.
    expect(second.before).toBe(first.before);

    const softSource = makeLayerSource(4, 4, (x, y) => (x === 0 && y === 0 ? 200 : 0));
    const hardSource = solidRectSource(4, 4);

    const firstStatus = await useSelectionStore
      .getState()
      .commitLayerAlphaSelection(first.requestId, softSource, 4, 4);
    expect(firstStatus).toBe('stale');
    expect(useSelectionStore.getState().selectionMaskPending).toBe(true);

    const secondStatus = await useSelectionStore
      .getState()
      .commitLayerAlphaSelection(second.requestId, hardSource, 4, 4);
    expect(secondStatus).toBe('applied');

    const state = useSelectionStore.getState();
    expect(state.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(state.selectionMask && maskAlphaAt(state.selectionMask, 0, 0)).toBe(0);
    expect(selectionHistoryEntries()).toHaveLength(1);

    await flushOutlinePhase();
    const outline = useSelectionStore.getState().marchingAntsOutline;
    expect(outline).not.toBeNull();
    // The outline belongs to the second (winning) mask: no contour near (0,0).
    const allPoints = outline?.lods.flatMap((lod) => lod.contours.flat()) ?? [];
    for (const point of allPoints) {
      expect(point.x === 0 && point.y === 0).toBe(false);
    }
  });

  it('fail restores the previous stable selection', () => {
    const { mask } = seedStableSelection();
    const { requestId, before } = useSelectionStore.getState().beginLayerAlphaSelection();

    useSelectionStore.getState().failLayerAlphaSelection(requestId, before);

    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.selectionMask).toBe(mask);
    expect(state.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(selectionHistoryEntries()).toHaveLength(0);
  });

  it('stale fail does not touch the newer pending request', () => {
    const first = useSelectionStore.getState().beginLayerAlphaSelection();
    const second = useSelectionStore.getState().beginLayerAlphaSelection();

    useSelectionStore.getState().failLayerAlphaSelection(first.requestId, first.before);

    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(true);
    expect(state.selectionMaskBuildId).toBe(second.requestId);
  });

  it('empty alpha clears an existing selection and records history', async () => {
    seedStableSelection();
    const { requestId } = useSelectionStore.getState().beginLayerAlphaSelection();

    const status = await useSelectionStore.getState().commitLayerAlphaSelection(
      requestId,
      makeLayerSource(4, 4, () => 0),
      4,
      4
    );

    const state = useSelectionStore.getState();
    expect(status).toBe('empty');
    expect(state.hasSelection).toBe(false);
    expect(state.selectionMask).toBeNull();
    expect(state.selectionPath).toEqual([]);
    expect(state.bounds).toBeNull();
    expect(state.selectionMaskPending).toBe(false);

    const entries = selectionHistoryEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry && entry.type === 'selection' && entry.before.hasSelection).toBe(true);
  });

  it('empty alpha over no selection writes no history', async () => {
    const { requestId } = useSelectionStore.getState().beginLayerAlphaSelection();

    const status = await useSelectionStore.getState().commitLayerAlphaSelection(
      requestId,
      makeLayerSource(4, 4, () => 0),
      4,
      4
    );

    expect(status).toBe('empty');
    expect(useSelectionStore.getState().hasSelection).toBe(false);
    expect(selectionHistoryEntries()).toHaveLength(0);
  });

  it('worker failure rejects; fail then restores the stable selection', async () => {
    seedStableSelection();
    const failingAdapter: SelectionMaskOperationAdapter = {
      run: vi.fn(() => Promise.reject(new Error('worker exploded'))),
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(failingAdapter);

    const { requestId, before } = useSelectionStore.getState().beginLayerAlphaSelection();
    await expect(
      useSelectionStore.getState().commitLayerAlphaSelection(requestId, solidRectSource(4, 4), 4, 4)
    ).rejects.toThrow(/worker exploded/);

    // Nothing landed yet; pending is still owned by this request.
    expect(useSelectionStore.getState().selectionMaskPending).toBe(true);

    useSelectionStore.getState().failLayerAlphaSelection(requestId, before);
    const state = useSelectionStore.getState();
    expect(state.selectionMaskPending).toBe(false);
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(selectionHistoryEntries()).toHaveLength(0);
  });

  it('outline phase failure keeps the exact mask and adds no history', async () => {
    seedStableSelection();
    useHistoryStore.getState().clear();
    const outlineError = new Error('outline exploded');
    const mask = solidRectSource(4, 4);
    const failingOutlineAdapter: SelectionMaskOperationAdapter = {
      run: vi.fn(() =>
        Promise.resolve({
          mask,
          hasSelection: true,
          path: [],
          bounds: { x: 1, y: 1, width: 2, height: 2 },
          outlineReady: Promise.reject(outlineError),
        })
      ),
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(failingOutlineAdapter);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { requestId } = useSelectionStore.getState().beginLayerAlphaSelection();
    const status = await useSelectionStore
      .getState()
      .commitLayerAlphaSelection(requestId, solidRectSource(4, 4), 4, 4);

    expect(status).toBe('applied');
    const state = useSelectionStore.getState();
    expect(state.selectionMask && maskAlphaAt(state.selectionMask, 1, 1)).toBe(255);
    expect(state.marchingAntsOutline).toBeNull();

    await flushOutlinePhase();
    // Mask intact, no extra history, failure logged with context.
    expect(useSelectionStore.getState().selectionMask).toBe(mask);
    expect(useSelectionStore.getState().marchingAntsOutline).toBeNull();
    expect(selectionHistoryEntries()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('outline phase failed'),
      expect.objectContaining({ requestId })
    );
    errorSpy.mockRestore();
  });
});
