import { beforeEach, describe, expect, it } from 'vitest';
import { useSelectionStore } from '../selection';
import { useHistoryStore } from '../history';
import { translateSelectionMask } from '../selectionMaskOperations';
import {
  resolveSelectionTransformProfile,
  resolveTransformSelectionMask,
} from '@/components/Canvas/freeTransform/freeTransformSessionUtils';
import type { MarchingAntsOutline } from '@/utils/marchingAntsLod';

function makeSoftMask(width: number, height: number): ImageData {
  // Irregular soft-alpha blob: not a filled rect, weights across 0-255.
  const mask = new ImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - width / 2;
      const dy = y - height / 2;
      const distance = Math.hypot(dx, dy);
      const alpha = Math.max(0, Math.min(255, Math.round((width / 3 - distance) * 40)));
      const index = (y * width + x) * 4;
      mask.data[index] = 255;
      mask.data[index + 1] = 255;
      mask.data[index + 2] = 255;
      mask.data[index + 3] = alpha;
    }
  }
  return mask;
}

function makeFilledRectMask(width: number, height: number): ImageData {
  const mask = new ImageData(width, height);
  for (let y = 2; y < 6; y += 1) {
    for (let x = 2; x < 6; x += 1) {
      const index = (y * width + x) * 4;
      mask.data[index] = 255;
      mask.data[index + 1] = 255;
      mask.data[index + 2] = 255;
      mask.data[index + 3] = 255;
    }
  }
  return mask;
}

function makeGarbageOutline(): MarchingAntsOutline {
  // Deliberately wrong display data: must never leak into real operations.
  return {
    lods: [
      {
        id: 'fine',
        step: 1,
        tolerance: 0.75,
        contours: [
          [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
            { x: 0, y: 1 },
          ],
        ],
        contourCount: 1,
        pointCount: 3,
        droppedContourCount: 0,
      },
    ],
    thresholdPixelCount: 1,
    generationMs: 0,
  };
}

function seedMaskOriginSelection(mask: ImageData, outline: MarchingAntsOutline | null) {
  useSelectionStore.setState({
    hasSelection: true,
    selectionMask: mask,
    selectionMaskPending: false,
    selectionPath: [],
    bounds: { x: 2, y: 2, width: 12, height: 12 },
    marchingAntsOutline: outline,
    showMarchingAnts: true,
  });
}

describe('mask-origin selection decoupling', () => {
  beforeEach(() => {
    useSelectionStore.getState().deselectAll();
    useHistoryStore.getState().clear();
  });

  it('drag-move translates the exact mask byte-for-byte and keeps path empty', () => {
    const mask = makeSoftMask(16, 16);
    const outline = makeGarbageOutline();
    seedMaskOriginSelection(mask, outline);

    const store = useSelectionStore.getState();
    store.beginMove({ x: 8, y: 8 });
    store.updateMove({ x: 11, y: 6 }, 16, 16);

    // During the drag only bounds/moveOffset shift; mask and contours untouched.
    const during = useSelectionStore.getState();
    expect(during.moveOffset).toEqual({ x: 3, y: -2 });
    expect(during.selectionMask).toBe(mask);
    expect(during.marchingAntsOutline).toBe(outline);

    useSelectionStore.getState().commitMove(16, 16);
    const after = useSelectionStore.getState();
    const expectedMask = translateSelectionMask(mask, 3, -2, 16, 16);
    expect(after.selectionMask).not.toBeNull();
    expect(after.selectionMask!.data).toEqual(expectedMask.data);
    expect(after.selectionPath).toEqual([]);
    expect(after.moveOffset).toBeNull();
    // Bounds derive from the translated mask exactly.
    expect(after.bounds).not.toBeNull();
    // Display outline followed the same integer delta.
    const fine = after.marchingAntsOutline?.lods[0];
    expect(fine?.contours[0]).toEqual([
      { x: 3, y: -2 },
      { x: 4, y: -2 },
      { x: 3, y: -1 },
    ]);
  });

  it('commitMoveByOffset translates the exact mask and clears selection when fully outside', () => {
    const mask = makeSoftMask(16, 16);
    seedMaskOriginSelection(mask, makeGarbageOutline());

    useSelectionStore.getState().commitMoveByOffset(2, 1, 16, 16);
    const moved = useSelectionStore.getState();
    expect(moved.hasSelection).toBe(true);
    expect(moved.selectionMask!.data).toEqual(translateSelectionMask(mask, 2, 1, 16, 16).data);

    useSelectionStore.getState().commitMoveByOffset(100, 100, 16, 16);
    const cleared = useSelectionStore.getState();
    expect(cleared.hasSelection).toBe(false);
    expect(cleared.selectionMask).toBeNull();
    expect(cleared.bounds).toBeNull();
  });

  it('cancelMove restores bounds without touching mask or outline', () => {
    const mask = makeSoftMask(16, 16);
    const outline = makeGarbageOutline();
    seedMaskOriginSelection(mask, outline);

    const store = useSelectionStore.getState();
    store.beginMove({ x: 8, y: 8 });
    store.updateMove({ x: 12, y: 12 }, 16, 16);
    useSelectionStore.getState().cancelMove();

    const state = useSelectionStore.getState();
    expect(state.bounds).toEqual({ x: 2, y: 2, width: 12, height: 12 });
    expect(state.selectionMask).toBe(mask);
    expect(state.marchingAntsOutline).toBe(outline);
    expect(state.moveOffset).toBeNull();
  });

  it('hit testing and layer mask access rely on the exact mask only', () => {
    const mask = makeSoftMask(16, 16);
    seedMaskOriginSelection(mask, makeGarbageOutline());

    const store = useSelectionStore.getState();
    expect(store.getSelectionMaskForLayer()).toBe(mask);
    // Center is fully selected; far corner is not.
    expect(store.isPointInSelection(8, 8)).toBe(true);
    expect(store.isPointInSelection(0, 0)).toBe(false);
  });

  it('transform profile resolves from the exact mask when the path is empty', () => {
    const rectMask = makeFilledRectMask(16, 16);
    expect(resolveSelectionTransformProfile({ selectionPath: [], selectionMask: rectMask })).toBe(
      'hard-rect'
    );
    const softMask = makeSoftMask(16, 16);
    expect(resolveSelectionTransformProfile({ selectionPath: [], selectionMask: softMask })).toBe(
      'soft-irregular'
    );
    // Path-origin selections keep the historical path-based profile.
    const rectPath = [
      [
        { x: 2, y: 2 },
        { x: 6, y: 2 },
        { x: 6, y: 6 },
        { x: 2, y: 6 },
        { x: 2, y: 2 },
      ],
    ];
    expect(resolveSelectionTransformProfile({ selectionPath: rectPath, selectionMask: null })).toBe(
      'hard-rect'
    );
  });

  it('resolveTransformSelectionMask binarizes hard-rect masks and keeps soft masks', () => {
    const rectMask = makeFilledRectMask(16, 16);
    const binarized = resolveTransformSelectionMask({
      hasSelection: true,
      selectionMask: rectMask,
      selectionPath: [],
    });
    expect(binarized).not.toBe(rectMask);
    expect(
      binarized!.data.every((value, index) => index % 4 !== 3 || value === 0 || value === 255)
    ).toBe(true);

    const softMask = makeSoftMask(16, 16);
    const kept = resolveTransformSelectionMask({
      hasSelection: true,
      selectionMask: softMask,
      selectionPath: [],
    });
    expect(kept).toBe(softMask);
  });

  it('display outline garbage never changes real operation results', () => {
    // Two selections: identical masks, one with a correct-looking outline and
    // one with garbage display data. Move results must be byte-identical.
    const maskA = makeSoftMask(16, 16);
    const maskB = makeSoftMask(16, 16);
    seedMaskOriginSelection(maskA, null);
    useSelectionStore.getState().commitMoveByOffset(3, 2, 16, 16);
    const resultA = useSelectionStore.getState().selectionMask!.data.slice();

    seedMaskOriginSelection(maskB, makeGarbageOutline());
    useSelectionStore.getState().commitMoveByOffset(3, 2, 16, 16);
    const resultB = useSelectionStore.getState().selectionMask!.data.slice();

    expect(resultB).toEqual(resultA);
  });
});
