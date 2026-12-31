import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { useLayerHistoryNavigation } from './useLayerHistoryNavigation';
import {
  flushHistoryThumbnailTasksForTest,
  resetHistoryThumbnailSchedulerForTest,
} from './historyThumbnailScheduler';

const layer = {
  id: 'layer-a',
  name: 'Layer A',
  type: 'raster' as const,
  locked: false,
  visible: true,
  opacity: 1,
  blendMode: 'normal' as const,
};

function selectionAt(x: number): SelectionSnapshot {
  return {
    hasSelection: true,
    selectionMask: new ImageData(new Uint8ClampedArray([0, 0, 0, 255]), 1, 1),
    selectionMaskPending: false,
    selectionPath: [[{ x, y: 0, type: 'polygonal' }]],
    bounds: { x, y: 0, width: 1, height: 1 },
    marchingAntsOutline: null,
  };
}

function createRenderer() {
  const layerHandle = { ctx: { putImageData: vi.fn() } };
  return {
    getLayer: vi.fn(() => layerHandle),
    getLayerImageData: vi.fn(),
    setLayerImageData: vi.fn(),
  };
}

describe('useLayerHistoryNavigation GPU history', () => {
  beforeEach(() => {
    useHistoryStore.setState({ undoStack: [], redoStack: [] });
    useSelectionStore.getState().deselectAll();
    resetHistoryThumbnailSchedulerForTest();
  });

  it.each([
    ['undo', false],
    ['redo', false],
    ['undo', true],
    ['redo', true],
  ] as const)('preserves rejected GPU-only %s, grouped=%s', async (direction, grouped) => {
    const before = selectionAt(1),
      after = selectionAt(5);
    const history = useHistoryStore.getState();
    history.pushTransform({
      entryId: 'gpu-transform',
      layers: grouped
        ? [
            { layerId: layer.id, gpuOnly: true, historyId: 'doc/0' },
            { layerId: 'layer-b', gpuOnly: true, historyId: 'doc/1' },
          ]
        : [{ layerId: layer.id, gpuOnly: true }],
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    if (direction === 'redo') history.undo();
    const selection = direction === 'undo' ? after : before;
    useSelectionStore.getState().applySnapshot(selection);
    const renderer = createRenderer();
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: history.undo,
        redo: history.redo,
        layers: [layer, { ...layer, id: 'layer-b' }],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory: vi.fn().mockResolvedValue(false),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
      })
    );
    await act(async () => {
      expect(await result.current.jumpToHistoryIndex(direction === 'undo' ? -1 : 0)).toBe(false);
    });
    expect(
      useHistoryStore.getState()[direction === 'undo' ? 'undoStack' : 'redoStack']
    ).toHaveLength(1);
    expect(useSelectionStore.getState().bounds).toEqual(selection.bounds);
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
  });
  it('applies GPU undo without CPU layer read/write and restores selection', async ({
    onTestFinished,
  }) => {
    // React act() can yield past the scheduler's zero-delay fallback before the explicit flush.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      resetHistoryThumbnailSchedulerForTest();
      vi.useRealTimers();
    });
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'move-1',
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    useSelectionStore.getState().applySnapshot(after);

    const renderer = createRenderer();
    const applyGpuStrokeHistory = vi.fn().mockResolvedValue(true);
    const syncGpuLayerForHistory = vi.fn();
    const updateThumbnail = vi.fn();
    const compositeAndRender = vi.fn();
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender,
        updateThumbnail,
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory,
      })
    );

    await act(async () => result.current.jumpToHistoryIndex(-1));

    expect(applyGpuStrokeHistory).toHaveBeenCalledWith('move-1', 'undo', layer.id);
    expect(renderer.getLayerImageData).not.toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(syncGpuLayerForHistory).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().bounds).toEqual(before.bounds);
    expect(compositeAndRender).toHaveBeenCalledTimes(1);
    expect(updateThumbnail).not.toHaveBeenCalled();
    flushHistoryThumbnailTasksForTest();
    expect(updateThumbnail).toHaveBeenCalledWith(layer.id);
  });

  it('applies a combined move-transform GPU history entry for undo', async () => {
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushTransform({
      entryId: 'move-transform-1',
      snapshotMode: 'gpu',
      layers: [{ layerId: layer.id, beforeImage: new ImageData(1, 1) }],
      selectionBefore: before,
      selectionAfter: after,
    });
    useSelectionStore.getState().applySnapshot(after);

    const renderer = createRenderer();
    const applyGpuStrokeHistory = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
      })
    );

    await act(async () => result.current.jumpToHistoryIndex(-1));

    expect(applyGpuStrokeHistory).toHaveBeenCalledWith('move-transform-1', 'undo', layer.id);
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().bounds).toEqual(before.bounds);
  });
  it('preserves a rejected GPU undo entry and selection when no CPU snapshot can restore pixels', async () => {
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'move-rejected-undo',
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    useSelectionStore.getState().applySnapshot(after);

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const renderer = createRenderer();
    const syncGpuLayerForHistory = vi.fn();
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory: vi.fn().mockResolvedValue(false),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory,
      })
    );

    let applied = true;
    await act(async () => {
      applied = await result.current.jumpToHistoryIndex(-1);
    });

    expect(applied).toBe(false);
    expect(renderer.getLayerImageData).not.toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(syncGpuLayerForHistory).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().bounds).toEqual(after.bounds);
    const undoStack = useHistoryStore.getState().undoStack;
    expect(undoStack[undoStack.length - 1]).toMatchObject({
      entryId: 'move-rejected-undo',
    });
    expect(useHistoryStore.getState().redoStack).toHaveLength(0);
    consoleError.mockRestore();
  });

  it('preserves a rejected GPU redo entry and selection when no CPU snapshot can restore pixels', async () => {
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'move-rejected-redo',
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    useHistoryStore.getState().undo();
    useSelectionStore.getState().applySnapshot(before);

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const renderer = createRenderer();
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory: vi.fn().mockResolvedValue(false),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory: vi.fn(),
      })
    );

    let applied = true;
    await act(async () => {
      applied = await result.current.jumpToHistoryIndex(0);
    });

    expect(applied).toBe(false);
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().bounds).toEqual(before.bounds);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    const redoStack = useHistoryStore.getState().redoStack;
    expect(redoStack[redoStack.length - 1]).toMatchObject({
      entryId: 'move-rejected-redo',
    });
    consoleError.mockRestore();
  });

  it('anchors floating selection before reading the undo entry', async () => {
    const beforeFloating = selectionAt(1);
    const afterFloating = selectionAt(5);
    const earlier = selectionAt(9);
    const onBeforeCanvasMutation = vi.fn(() => {
      useHistoryStore.getState().pushStroke({
        layerId: layer.id,
        entryId: 'move-created-by-anchor',
        snapshotMode: 'gpu',
        selectionBefore: beforeFloating,
        selectionAfter: afterFloating,
      });
    });
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'older-entry',
      snapshotMode: 'gpu',
      selectionBefore: earlier,
      selectionAfter: beforeFloating,
    });
    const applyGpuStrokeHistory = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        onBeforeCanvasMutation,
        layerRendererRef: { current: createRenderer() } as never,
        applyGpuStrokeHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory: vi.fn(),
      })
    );

    await act(async () => {
      result.current.handleUndo();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onBeforeCanvasMutation).toHaveBeenCalledWith('history-undo');
    expect(applyGpuStrokeHistory).toHaveBeenCalledWith('move-created-by-anchor', 'undo', layer.id);
    const { undoStack, redoStack } = useHistoryStore.getState();
    expect(undoStack[undoStack.length - 1]).toMatchObject({ entryId: 'older-entry' });
    expect(redoStack[redoStack.length - 1]).toMatchObject({ entryId: 'move-created-by-anchor' });
  });

  it('applies GPU redo without CPU layer read/write and restores selection', async ({
    onTestFinished,
  }) => {
    // React act() can yield past the scheduler's zero-delay fallback before the explicit flush.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      resetHistoryThumbnailSchedulerForTest();
      vi.useRealTimers();
    });
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'move-2',
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    useHistoryStore.getState().undo();
    useSelectionStore.getState().applySnapshot(before);

    const renderer = createRenderer();
    const updateThumbnail = vi.fn();
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        layerRendererRef: { current: renderer } as never,
        applyGpuStrokeHistory: vi.fn().mockResolvedValue(true),
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail,
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory: vi.fn(),
      })
    );

    await act(async () => {
      result.current.handleRedo();
      await Promise.resolve();
    });

    expect(renderer.getLayerImageData).not.toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(useSelectionStore.getState().bounds).toEqual(after.bounds);
    expect(updateThumbnail).not.toHaveBeenCalled();
    flushHistoryThumbnailTasksForTest();
    expect(updateThumbnail).toHaveBeenCalledWith(layer.id);
  });

  it('anchors floating selection before reading the redo entry', async () => {
    const before = selectionAt(1);
    const after = selectionAt(5);
    useHistoryStore.getState().pushStroke({
      layerId: layer.id,
      entryId: 'move-before-redo',
      snapshotMode: 'gpu',
      selectionBefore: before,
      selectionAfter: after,
    });
    useHistoryStore.getState().undo();
    const onBeforeCanvasMutation = vi.fn(() => {
      useHistoryStore.getState().pushStroke({
        layerId: layer.id,
        entryId: 'anchor-before-redo',
        snapshotMode: 'gpu',
        selectionBefore: before,
        selectionAfter: after,
      });
      useHistoryStore.getState().undo();
    });
    const applyGpuStrokeHistory = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        undo: useHistoryStore.getState().undo,
        redo: useHistoryStore.getState().redo,
        layers: [layer],
        onBeforeCanvasMutation,
        layerRendererRef: { current: createRenderer() } as never,
        applyGpuStrokeHistory,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        updateThumbnail: vi.fn(),
        updateThumbnailWithSize: vi.fn(),
        syncGpuLayerForHistory: vi.fn(),
      })
    );

    await act(async () => result.current.jumpToHistoryIndex(0));

    expect(onBeforeCanvasMutation).toHaveBeenCalledWith('history-redo');
    expect(applyGpuStrokeHistory).toHaveBeenCalledWith('anchor-before-redo', 'redo', layer.id);
  });
});

it.each(['cpu', 'gpu'])('holds grouped %s transform until all layers succeed', async (mode) => {
  const { bumpDocumentSessionEpoch } = await import('@/stores/desktopWorkspaceState');
  const { documentWriteActive } = await import('@/document/transactions');
  useHistoryStore.setState({ undoStack: [], redoStack: [] });
  const history = useHistoryStore.getState(),
    layers = [layer, { ...layer, id: 'b' }],
    renderer = createRenderer();
  const saved = new ImageData(1, 1);
  saved.data[0] = 71;
  renderer.getLayerImageData.mockReturnValue(saved);
  renderer.setLayerImageData
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw Error('second');
    });
  history.pushTransform({
    entryId: 'group',
    snapshotMode: mode as 'gpu' | 'cpu',
    layers: layers.map((l) =>
      mode === 'gpu'
        ? { layerId: l.id, gpuOnly: true, historyId: l.id }
        : { layerId: l.id, beforeImage: new ImageData(1, 1) }
    ),
  });
  const cursor = useHistoryStore.getState().undoStack;
  const { result } = renderHook(() =>
    useLayerHistoryNavigation({
      undo: history.undo,
      redo: history.redo,
      layers,
      layerRendererRef: { current: renderer } as never,
      applyGpuStrokeHistory: async () => {
        expect(documentWriteActive()).toBe(true);
        expect(useHistoryStore.getState().undoStack).toBe(cursor);
        bumpDocumentSessionEpoch();
        useHistoryStore.setState({ undoStack: [], redoStack: [] });
        return true;
      },
      markLayerDirty: vi.fn(),
      compositeAndRender: vi.fn(),
      updateThumbnail: vi.fn(),
      updateThumbnailWithSize: vi.fn(),
    })
  );
  if (mode === 'cpu') {
    await expect(result.current.jumpToHistoryIndex(-1)).rejects.toThrow('second');
    expect(renderer.setLayerImageData.mock.calls.slice(2)).toEqual([
      ['b', saved],
      [layer.id, saved],
    ]);
    expect(useHistoryStore.getState().undoStack).toBe(cursor);
  } else {
    expect(await result.current.jumpToHistoryIndex(-1)).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  }
  expect(useHistoryStore.getState().redoStack).toHaveLength(0);
  expect(documentWriteActive()).toBe(false);
});

it('jumps across stroke and transform after a resize boundary, rejecting an old document', async () => {
  const { bumpDocumentSessionEpoch } = await import('@/stores/desktopWorkspaceState');
  const { documentTarget } = await import('@/document/transactions');
  const history = useHistoryStore.getState();
  history.clear();
  const renderer = createRenderer();
  const pixel = (value: number) => {
    const p = new ImageData(1, 1);
    p.data[0] = value;
    return p;
  };
  let live = pixel(33);
  renderer.getLayerImageData.mockImplementation(() => pixel(live.data[0]!));
  renderer.setLayerImageData.mockImplementation((_id: string, p: ImageData) => {
    live = p;
  });
  history.pushStroke({
    layerId: layer.id,
    entryId: 'stroke',
    snapshotMode: 'cpu',
    beforeImage: pixel(11),
  });
  history.pushTransform({
    entryId: 'transform',
    layers: [{ layerId: layer.id, beforeImage: pixel(22) }],
  });
  bumpDocumentSessionEpoch('resize');
  const { result } = renderHook(() =>
    useLayerHistoryNavigation({
      undo: history.undo,
      redo: history.redo,
      layers: [layer],
      layerRendererRef: { current: renderer } as never,
      markLayerDirty: vi.fn(),
      compositeAndRender: vi.fn(),
      updateThumbnail: vi.fn(),
      updateThumbnailWithSize: vi.fn(),
    })
  );
  for (const [index, expected] of [
    [-1, 11],
    [1, 33],
  ] as const) {
    expect(await result.current.jumpToHistoryIndex(index)).toBe(true);
    expect(live.data[0]).toBe(expected);
  }
  expect(documentTarget().expectedRevision).toBe(4);
  bumpDocumentSessionEpoch();
  expect(await result.current.jumpToHistoryIndex(-1)).toBe(false);
  expect(live.data[0]).toBe(33);
  history.clear();
});

it('compensates a selection undo when the following GPU transform rejects a mixed jump', async () => {
  const history = useHistoryStore.getState();
  history.clear();
  const before = selectionAt(1),
    after = selectionAt(3);
  history.pushTransform({
    entryId: 'blocked-transform',
    snapshotMode: 'gpu',
    layers: [{ layerId: layer.id, gpuOnly: true }],
  });
  history.pushSelection(before);
  const original = useHistoryStore.getState().undoStack.slice();
  useSelectionStore.getState().applySnapshot(after);
  const gpu = vi.fn(async () => {
    expect(useSelectionStore.getState().bounds).toEqual(before.bounds);
    return false;
  });
  const { result } = renderHook(() =>
    useLayerHistoryNavigation({
      undo: history.undo,
      redo: history.redo,
      layers: [layer],
      layerRendererRef: { current: createRenderer() } as never,
      applyGpuStrokeHistory: gpu,
      markLayerDirty: vi.fn(),
      compositeAndRender: vi.fn(),
      updateThumbnail: vi.fn(),
      updateThumbnailWithSize: vi.fn(),
    })
  );
  expect(await result.current.jumpToHistoryIndex(-1)).toBe(false);
  expect(gpu).toHaveBeenCalledOnce();
  expect(useSelectionStore.getState().bounds).toEqual(after.bounds);
  const live = useHistoryStore.getState();
  expect(live.undoStack).toEqual(original);
  expect(live.redoStack).toHaveLength(0);
  history.clear();
});
