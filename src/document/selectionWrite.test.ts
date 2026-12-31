import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { publishSelection, maskPublication } from './selectionWrite';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import {
  documentTarget,
  documentWriteActive,
  invalidateDocumentDevice,
  beginHydration,
} from './transactions';

beforeEach(() => {
  bumpDocumentSessionEpoch();
  useHistoryStore.getState().clear();
  useSelectionStore.getState().deselectAll();
});
afterEach(() => {
  vi.restoreAllMocks();
});
it('restores the old mask and both stacks if selection history publication throws', () => {
  const h = useHistoryStore.getState();
  const version = documentTarget();
  const sel = useSelectionStore.getState();
  vi.spyOn(h, 'pushSelection').mockImplementation(() => {
    throw Error('rejected');
  });
  expect(() => publishSelection(() => sel.selectAll(8, 8))).toThrow('rejected');
  expect(useSelectionStore.getState().hasSelection).toBe(false);
  expect(useHistoryStore.getState().undoStack).toBe(h.undoStack);
  expect(useHistoryStore.getState().redoStack).toBe(h.redoStack);
  expect(documentTarget()).toEqual(version);
  expect(documentWriteActive()).toBe(false);
});
it.each(['device', 'owner', 'selection', 'writer'])(
  'rejects asynchronous publication after %s changes',
  (mode) => {
    const sel = useSelectionStore.getState();
    const p = maskPublication(sel.createSnapshot(), sel.selectionMaskBuildId);
    if (mode === 'device') invalidateDocumentDevice();
    if (mode === 'owner') bumpDocumentSessionEpoch();
    if (mode === 'selection') sel.selectAll(8, 8);
    const release = mode === 'writer' ? beginHydration() : undefined;
    const apply = vi.fn();
    try {
      expect(p.commit(apply, true)).toBe(false);
      expect(apply).not.toHaveBeenCalled();
      expect(useSelectionStore.getState().hasSelection).toBe(mode === 'selection');
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    } finally {
      release?.();
    }
  }
);

it('clears inverted full selections and discards outdated vector contours after partial inversion', () => {
  const s = useSelectionStore.getState();
  publishSelection(() => s.selectAll(8, 8));
  publishSelection(() => s.invertSelection(8, 8));
  expect(useSelectionStore.getState()).toMatchObject({
    hasSelection: false,
    bounds: null,
    selectionMask: null,
  });
  const data = new ImageData(8, 8);
  for (let i = 0; i < 16; i++) data.data[i * 4 + 3] = 255;
  s.applySnapshot({
    ...s.createSnapshot(),
    selectionMask: data,
    hasSelection: true,
    bounds: { x: 0, y: 0, width: 8, height: 2 },
    selectionPath: [[{ x: 1, y: 1, type: 'polygonal' }]],
  });
  publishSelection(() => s.invertSelection(8, 8));
  expect(useSelectionStore.getState()).toMatchObject({
    hasSelection: true,
    bounds: { x: 0, y: 2, width: 8, height: 6 },
    selectionPath: [],
  });
});
