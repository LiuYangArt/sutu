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

  it('applies GPU undo without CPU layer read/write and restores selection', async () => {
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

  it('applies GPU redo without CPU layer read/write and restores selection', async () => {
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
