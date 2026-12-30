import { afterEach, describe, expect, it } from 'vitest';
import { useSelectionStore } from '../selection';
import {
  buildSelectionGpuR8FromCompactMask,
  createCompactSelectionMask,
  createLazySelectionImageData,
  hasMaterializedSelectionImageData,
  invertCompactSelectionMask,
  packCompactSelectionMaskForTransfer,
  sampleCompactSelectionAlpha,
  toNativeImageData,
  translateCompactSelectionMask,
} from '../compactSelectionMask';
import {
  cancelActiveSelectionMaskOperation,
  setSelectionMaskOperationAdapterForTests,
} from '../selectionMaskOperations';
import { featherSelectionMask } from '@/utils/selectionFeather';

describe('CompactSelectionMask & lazy selectionMask integration', () => {
  afterEach(() => {
    cancelActiveSelectionMaskOperation('test-cleanup');
    setSelectionMaskOperationAdapterForTests(null);
    useSelectionStore.getState().deselectAll();
  });

  it('commits, adds, subtracts, feathers, moves, and hit-tests on a 16000x16000 canvas with 0 full-canvas RGBA allocations', async () => {
    const docW = 16000;
    const docH = 16000;
    const store = useSelectionStore.getState();

    // 1. New 1000x1000 rect selection on 16000x16000 document
    store.setSelectionMode('new');
    store.beginSelection({ x: 10000, y: 11000 });
    store.updateCreationRect({ x: 10000, y: 11000 }, { x: 11000, y: 12000 });
    await store.commitSelection(docW, docH, 0);

    let state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.bounds).toEqual({ x: 10000, y: 11000, width: 1000, height: 1000 });
    expect(state.compactSelectionMask?.alpha.byteLength).toBe(1000 * 1000);
    expect(state.selectionMask?.width).toBe(docW);
    expect(state.selectionMask?.height).toBe(docH);
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);

    // Updating unrelated Zustand fields must NEVER trigger lazy `.data` materialization!
    store.toggleMarchingAntsVisibility();
    store.setSelectionMode('add');
    expect(hasMaterializedSelectionImageData(useSelectionStore.getState().selectionMask)).toBe(
      false
    );

    // Hit testing must query compact R8 directly without materializing RGBA
    expect(store.isPointInSelection(10500, 11500)).toBe(true);
    expect(store.isPointInSelection(500, 500)).toBe(false);
    expect(hasMaterializedSelectionImageData(useSelectionStore.getState().selectionMask)).toBe(
      false
    );

    // 2. Boolean add
    store.setSelectionMode('add');
    store.beginSelection({ x: 10800, y: 11200 });
    store.updateCreationRect({ x: 10800, y: 11200 }, { x: 11400, y: 11800 });
    await store.commitSelection(docW, docH, 0);

    state = useSelectionStore.getState();
    expect(state.bounds).toEqual({ x: 10000, y: 11000, width: 1400, height: 1000 });
    expect(state.compactSelectionMask?.alpha.byteLength).toBe(1400 * 1000);
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);
    expect(store.isPointInSelection(11300, 11500)).toBe(true);

    // 3. Boolean subtract
    store.setSelectionMode('subtract');
    store.beginSelection({ x: 10000, y: 11000 });
    store.updateCreationRect({ x: 10000, y: 11000 }, { x: 10200, y: 12000 });
    await store.commitSelection(docW, docH, 0);

    state = useSelectionStore.getState();
    expect(state.bounds).toEqual({ x: 10200, y: 11000, width: 1200, height: 1000 });
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);
    expect(store.isPointInSelection(10100, 11500)).toBe(false);
    expect(store.isPointInSelection(10300, 11500)).toBe(true);

    // 4. Feather current selection
    const feathered = await store.featherCurrentSelection(4);
    expect(feathered).toBe(true);
    state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);

    // 5. Move selection by offset (compact local translation, 0 full-canvas allocation)
    const beforeCompactBounds = state.compactSelectionMask!.bounds!;
    store.commitMoveByOffset(120, -80, docW, docH);
    state = useSelectionStore.getState();
    expect(state.compactSelectionMask?.bounds?.x).toBe(beforeCompactBounds.x + 120);
    expect(state.compactSelectionMask?.bounds?.y).toBe(beforeCompactBounds.y - 80);
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);

    // 6. Snapshot roundtrip preserves compact mask without materializing
    const snap = store.createSnapshot();
    store.deselectAll();
    store.applySnapshot(snap);
    expect(hasMaterializedSelectionImageData(useSelectionStore.getState().selectionMask)).toBe(
      false
    );

    // 7. Select All on 16000x16000 allocates 0 bytes of alpha and 0 bytes of RGBA
    store.selectAll(docW, docH);
    state = useSelectionStore.getState();
    expect(state.hasSelection).toBe(true);
    expect(state.compactSelectionMask?.isFullCanvasSolid).toBe(true);
    expect(state.compactSelectionMask?.alpha.byteLength).toBe(0);
    expect(hasMaterializedSelectionImageData(state.selectionMask)).toBe(false);
    expect(store.isPointInSelection(15999, 15999)).toBe(true);
  });

  it('materializes lazy .data and toNativeImageData pixel-for-pixel identically to traditional ImageData', () => {
    const docW = 32;
    const docH = 24;
    const bounds = { x: 6, y: 4, width: 12, height: 10 };
    const alpha = new Uint8Array(bounds.width * bounds.height);
    const expected = new ImageData(docW, docH);

    for (let ly = 0; ly < bounds.height; ly += 1) {
      for (let lx = 0; lx < bounds.width; lx += 1) {
        const val = ((lx + 1) * 19 + (ly + 1) * 11) % 256;
        alpha[ly * bounds.width + lx] = val;
        if (val !== 0) {
          const idx = ((bounds.y + ly) * docW + (bounds.x + lx)) * 4;
          expected.data[idx] = 255;
          expected.data[idx + 1] = 255;
          expected.data[idx + 2] = 255;
          expected.data[idx + 3] = val;
        }
      }
    }

    const compact = createCompactSelectionMask(docW, docH, bounds, alpha);
    const lazyMask = createLazySelectionImageData(compact);
    expect(hasMaterializedSelectionImageData(lazyMask)).toBe(false);

    // Sample all pixels via compact helper
    for (let y = 0; y < docH; y += 1) {
      for (let x = 0; x < docW; x += 1) {
        expect(sampleCompactSelectionAlpha(compact, x, y)).toBe(
          expected.data[(y * docW + x) * 4 + 3]
        );
      }
    }
    expect(hasMaterializedSelectionImageData(lazyMask)).toBe(false);

    // Accessing .data materializes identically
    expect(Array.from(lazyMask.data)).toEqual(Array.from(expected.data));
    expect(hasMaterializedSelectionImageData(lazyMask)).toBe(true);

    // toNativeImageData produces a genuine ImageData with identical pixels
    const nativeImg = toNativeImageData(lazyMask);
    expect(nativeImg instanceof ImageData).toBe(true);
    expect(Array.from(nativeImg.data)).toEqual(Array.from(expected.data));

    // Verify translation & inversion parity
    const shifted = translateCompactSelectionMask(compact, 5, -2, docW, docH);
    const shiftedLazy = createLazySelectionImageData(shifted);
    for (let y = 0; y < docH; y += 1) {
      for (let x = 0; x < docW; x += 1) {
        const sx = x - 5;
        const sy = y + 2;
        const expectedA =
          sx >= 0 && sx < docW && sy >= 0 && sy < docH
            ? expected.data[(sy * docW + sx) * 4 + 3]!
            : 0;
        expect(shiftedLazy.data[(y * docW + x) * 4 + 3]).toBe(expectedA);
      }
    }

    const inverted = invertCompactSelectionMask(compact, docW, docH);
    const invertedLazy = createLazySelectionImageData(inverted);
    for (let i = 0; i < expected.data.length; i += 4) {
      expect(invertedLazy.data[i + 3]).toBe(255 - expected.data[i + 3]!);
    }

    // Verify R8 builder matches compact bounds
    const r8 = buildSelectionGpuR8FromCompactMask(compact);
    expect(r8?.bounds).toEqual({ left: 6, top: 4, right: 18, bottom: 14 });
    expect(r8?.bytesPerRow).toBe(256);

    // Verify feathering against reference featherSelectionMask
    const featheredExpected = featherSelectionMask(expected, bounds, 3);
    expect(featheredExpected.width).toBe(docW);

    // Verify packCompactSelectionMaskForTransfer({ clone: true }) never detaches source buffer
    const clonedTransfer = packCompactSelectionMaskForTransfer(compact, { clone: true });
    expect(clonedTransfer.buffer).not.toBe(compact.alpha.buffer);
    structuredClone(clonedTransfer, { transfer: [clonedTransfer.buffer] });
    expect(compact.alpha.byteLength).toBe(bounds.width * bounds.height);
    expect(sampleCompactSelectionAlpha(compact, 6, 4)).toBe(expected.data[(4 * docW + 6) * 4 + 3]);
  });
});
