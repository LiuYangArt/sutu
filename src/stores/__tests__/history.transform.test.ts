import { beforeEach, describe, expect, it } from 'vitest';
import { useHistoryStore } from '../history';
import type { SelectionSnapshot } from '../selection';

function createSelectionSnapshot(hasSelection: boolean): SelectionSnapshot {
  return {
    hasSelection,
    selectionMask: hasSelection ? new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1) : null,
    selectionMaskPending: false,
    selectionPath: hasSelection ? [[{ x: 1, y: 1, type: 'polygonal' }]] : [],
    bounds: hasSelection ? { x: 1, y: 1, width: 1, height: 1 } : null,
    marchingAntsOutline: null,
  };
}

describe('HistoryStore - transform entry', () => {
  beforeEach(() => {
    useHistoryStore.getState().clear();
  });

  it('stores cloned multi-layer snapshots and selection snapshots', () => {
    const store = useHistoryStore.getState();
    const beforeA = new ImageData(new Uint8ClampedArray([1, 2, 3, 255]), 1, 1);
    const afterA = new ImageData(new Uint8ClampedArray([9, 8, 7, 255]), 1, 1);
    const beforeB = new ImageData(new Uint8ClampedArray([4, 5, 6, 255]), 1, 1);
    const selectionBefore = createSelectionSnapshot(true);
    const selectionAfter = createSelectionSnapshot(false);

    store.pushTransform({
      entryId: 'transform-entry-1',
      layers: [
        {
          layerId: 'layer-a',
          beforeImage: beforeA,
          afterImage: afterA,
        },
        {
          layerId: 'layer-b',
          beforeImage: beforeB,
        },
      ],
      selectionBefore,
      selectionAfter,
    });

    beforeA.data[0] = 99;
    afterA.data[0] = 66;
    beforeB.data[0] = 77;

    const entry = useHistoryStore.getState().undoStack[0];
    expect(entry?.type).toBe('transform');
    if (!entry || entry.type !== 'transform') return;
    expect(entry.layers[0]?.beforeImage?.data[0]).toBe(1);
    expect(entry.layers[0]?.afterImage?.data[0]).toBe(9);
    expect(entry.layers[1]?.beforeImage?.data[0]).toBe(4);
    expect(entry.selectionBefore).toBe(selectionBefore);
    expect(entry.selectionAfter).toBe(selectionAfter);
  });

  it('keeps a single document entry and supports undo/redo transitions', () => {
    const store = useHistoryStore.getState();
    store.pushTransform({
      entryId: 'transform-entry-2',
      layers: [
        {
          layerId: 'layer-a',
          beforeImage: new ImageData(1, 1),
          afterImage: new ImageData(1, 1),
        },
      ],
    });

    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    const undone = store.undo();
    expect(undone?.type).toBe('transform');
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(useHistoryStore.getState().redoStack).toHaveLength(1);

    const redone = store.redo();
    expect(redone?.type).toBe('transform');
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().redoStack).toHaveLength(0);
  });
});

it('evicts a transform as one entry when any member is evicted', () => {
  const state = useHistoryStore.getState();
  state.clear();
  state.pushTransform({
    entryId: 'doc',
    snapshotMode: 'gpu',
    layers: [
      { layerId: 'a', gpuOnly: true, historyId: 'doc/0' },
      { layerId: 'b', gpuOnly: true, historyId: 'doc/1' },
    ],
  });
  state.undo();
  expect(useHistoryStore.getState().redoStack).toHaveLength(1);
  state.removeEntriesById(['doc/1']);
  expect(useHistoryStore.getState().redoStack).toHaveLength(0);
});
