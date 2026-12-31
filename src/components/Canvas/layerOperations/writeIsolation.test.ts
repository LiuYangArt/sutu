import { editStack, replayStack } from './stackTransaction';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import {
  documentTarget,
  documentWriteActive,
  committedSnapshotCurrent,
  documentNeedsRecovery,
  requireDocumentRecovery,
} from '@/document/transactions';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { LayerRenderer } from '@/utils/layerRenderer';
import { captureStrokeOwner, replayStroke } from './strokeWrite';
import { orderCanvasEdit, waitForCanvasEdits } from './canvasEditOrder';
import { mergeTransaction } from './mergeTransaction';
import { useLayerOperations } from '../useLayerOperations';
import * as shared from './shared';

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, ready };
}
function runtime() {
  const renderer = new LayerRenderer(4, 4);
  renderer.createLayer('a', {});
  renderer.createLayer('b', {});
  return {
    layerRendererRef: { current: renderer },
    markLayerDirty: vi.fn(),
    updateThumbnail: vi.fn(),
    compositeAndRender: vi.fn(),
  };
}
beforeEach(() => {
  bumpDocumentSessionEpoch();
  useHistoryStore.getState().clear();
  const layers = ['a', 'b'].map(
    (id): Layer => ({
      id,
      name: id,
      type: 'raster',
      opacity: 100,
      visible: true,
      locked: false,
      blendMode: 'normal',
    })
  );
  useDocumentStore.setState({
    width: 4,
    height: 4,
    layers,
    activeLayerId: 'b',
    selectedLayerIds: ['b'],
    isDirty: false,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  bumpDocumentSessionEpoch();
});
it('runs independent surfaces and a recycled surface without releasing old queued writes', async () => {
  const a = { current: {} },
    b = { current: {} },
    hold = barrier(),
    next = barrier();
  const slow = orderCanvasEdit(
    a,
    async () => {
      await hold.ready;
      return 1;
    },
    0
  );
  const skipped = vi.fn(async () => 2);
  const stale = orderCanvasEdit(a, skipped, 0);
  expect(await orderCanvasEdit(b, async () => 3, 0)).toBe(3);
  bumpDocumentSessionEpoch();
  const fresh = orderCanvasEdit(
    a,
    async () => {
      await next.ready;
      return 4;
    },
    0
  );
  const tail = waitForCanvasEdits(a);
  hold.release();
  expect(await slow).toBe(1);
  expect(await stale).toBe(0);
  expect(skipped).not.toHaveBeenCalled();
  expect(waitForCanvasEdits(a)).toBe(tail);
  next.release();
  expect(await fresh).toBe(4);
});
it('does not publish an import after decoding across a document switch', async () => {
  const r = runtime(),
    hold = barrier(),
    cleanup = vi.fn();
  const decoded = vi.spyOn(shared, 'decodeImageBlob').mockImplementation(async () => {
    await hold.ready;
    return { source: document.createElement('canvas'), width: 4, height: 4, cleanup };
  });
  const { result } = renderHook(() =>
    useLayerOperations({
      ...r,
      width: 4,
      height: 4,
      activeLayerId: 'b',
      layers: useDocumentStore.getState().layers,
    })
  );
  const work = result.current.handleImportImageFiles([
    new File(['fixture'], 'fake.png', { type: 'image/png' }),
  ]);
  expect(decoded).toHaveBeenCalledOnce();
  bumpDocumentSessionEpoch();
  hold.release();
  await work;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(useDocumentStore.getState().layers).toHaveLength(2);
  expect(useHistoryStore.getState().undoStack).toHaveLength(0);
});
it('refuses a late stroke even when the layer id and renderer were reused', () => {
  const r = runtime(),
    owner = captureStrokeOwner(r.layerRendererRef, 'b'),
    publish = vi.fn();
  bumpDocumentSessionEpoch();
  expect(owner.publish(publish)).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});
it.each(['reject', 'throw', 'switch', 'success'])(
  'holds the cursor during an asynchronous stroke replay: %s',
  async (mode) => {
    const r = runtime(),
      hold = barrier();
    const h = useHistoryStore.getState();
    h.pushStroke({ layerId: 'b', entryId: 'paint', snapshotMode: 'gpu' });
    const origin = documentTarget();
    const replay = replayStroke(r.layerRendererRef, 'undo', async (current) => {
      await hold.ready;
      if (mode === 'throw') throw Error('GPU_FAIL');
      return current() && mode === 'success';
    });
    expect(documentWriteActive()).toBe(true);
    expect(committedSnapshotCurrent(origin)).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    if (mode === 'switch') {
      bumpDocumentSessionEpoch();
      h.clear();
    }
    hold.release();
    if (mode === 'throw') await expect(replay).rejects.toThrow('GPU_FAIL');
    else expect(await replay).toBe(mode === 'success');
    expect(useHistoryStore.getState().undoStack).toHaveLength(
      mode === 'switch' || mode === 'success' ? 0 : 1
    );
    expect(useHistoryStore.getState().redoStack).toHaveLength(mode === 'success' ? 1 : 0);
    expect(documentWriteActive()).toBe(false);
  }
);
it('does not merge after delayed readback crossed into a new session', async () => {
  const r = runtime(),
    hold = barrier(),
    original = useDocumentStore.getState().layers;
  const pending = mergeTransaction(
    {
      ...r,
      hasPendingGpuCpuSyncTiles: () => true,
      syncGpuLayerForHistory: async () => {
        await hold.ready;
        return true;
      },
    },
    ['a', 'b'],
    false,
    vi.fn()
  );
  expect(documentWriteActive()).toBe(true);
  bumpDocumentSessionEpoch();
  hold.release();
  expect(await pending).toBe(0);
  expect(useDocumentStore.getState().layers).toBe(original);
  expect(r.markLayerDirty).not.toHaveBeenCalled();
});
it('blocks publishing and saving an unconfirmed rollback only for its own session', () => {
  const target = documentTarget();
  requireDocumentRecovery(target);
  expect(documentNeedsRecovery()).toBe(true);
  expect(committedSnapshotCurrent(target)).toBe(false);
  bumpDocumentSessionEpoch();
  requireDocumentRecovery(target);
  expect(documentWriteActive()).toBe(false);
});
it('keeps import history bounded to its rectangle on a logical 8K document', async () => {
  const r = runtime();
  useDocumentStore.setState({ width: 8192, height: 8192 });
  const read = vi.spyOn(r.layerRendererRef.current, 'getLayerImageData');
  const write = vi
    .spyOn(r.layerRendererRef.current, 'setLayerImageData')
    .mockImplementation(() => undefined);
  const pixels = new ImageData(128, 128);
  expect(
    await editStack(r, {
      type: 'layer.import',
      id: 'placed',
      name: 'placed',
      pixels,
      x: 8000,
      y: 8000,
    })
  ).toBe(true);
  const entry = useHistoryStore.getState().undoStack[0];
  expect(entry?.type === 'layerStack' && entry.changed[0]?.pixels?.data.length).toBe(65536);
  expect(await replayStack(r, 'undo')).toBe(true);
  expect(await replayStack(r, 'redo')).toBe(true);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith('placed', pixels, 8000, 8000);
  expect(read).not.toHaveBeenCalled();
});
it('retains competing history and blocks saves on uncertain replay publication', async () => {
  const h = useHistoryStore.getState();
  h.pushStroke({ layerId: 'b', entryId: 'first', snapshotMode: 'gpu' });
  const origin = documentTarget();
  await expect(
    replayStroke(runtime().layerRendererRef, 'undo', async () => {
      h.pushStroke({ layerId: 'b', entryId: 'newer', snapshotMode: 'gpu' });
      return true;
    })
  ).rejects.toThrow('HISTORY_CURSOR_CHANGED');
  expect(useHistoryStore.getState().undoStack.slice(-1)[0]).toMatchObject({ entryId: 'newer' });
  expect(documentNeedsRecovery()).toBe(true);
  expect(committedSnapshotCurrent(origin)).toBe(false);
});

it('rejects selection history from a retired document without advancing the cursor', async () => {
  const { useSelectionStore } = await import('@/stores/selection');
  const before = useSelectionStore.getState().createSnapshot();
  useHistoryStore.getState().pushSelection(before);
  const h = useHistoryStore.getState();
  bumpDocumentSessionEpoch();
  expect(await replayStroke(runtime().layerRendererRef, 'undo', async () => true)).toBe(false);
  expect(useHistoryStore.getState().undoStack).toBe(h.undoStack);
  expect(documentWriteActive()).toBe(false);
});
