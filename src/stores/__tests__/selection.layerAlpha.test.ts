import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '../selection';
import { useHistoryStore } from '../history';
import {
  cancelActiveSelectionMaskOperation,
  runSelectionMaskOperation,
  setSelectionMaskOperationAdapterForTests,
  type SelectionMaskOperationAdapter,
} from '../selectionMaskOperations';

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

  it('traces contours only for alpha > 128 while bounds keep soft pixels', async () => {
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
    expect(result.path.length).toBeGreaterThan(0);
    // Marching ants approximate the > 128 region only; the soft stray pixel at
    // (0,0) must not produce its own contour.
    for (const contour of result.path) {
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
    expect(result.path.length).toBeGreaterThanOrEqual(2);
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

  it('commit applies mask, path and bounds atomically and pushes one history entry', async () => {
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
    expect(state.selectionPath.length).toBeGreaterThan(0);
    expect(state.revision).toBeGreaterThan(revisionBefore);
    expect(state.showMarchingAnts).toBe(true);

    const entries = selectionHistoryEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry && entry.type === 'selection' && entry.before.hasSelection).toBe(false);
  });

  it('stale commit cannot land and the latest request wins', async () => {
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
});
