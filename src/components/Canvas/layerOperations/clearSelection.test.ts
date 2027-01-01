import { registerStackActions } from '@/document/stackActions';
import { requestFill } from './fillLayer';
import {
  documentTarget,
  documentWriteActive,
  committedSnapshotCurrent,
  invalidateDocumentDevice,
  prepareWrite,
} from '@/document/transactions';
import { markLayerContentChanged, notePaintStrokeActive } from '@/stores/canvasContentActivity';
import { stageBinaryTiles } from './clearSelectionCpu';
import { registerDocumentActions } from '@/document/actions';
let detach: (() => void) | undefined;
import { renderHook } from '@testing-library/react';
import { useLayerHistoryNavigation } from './useLayerHistoryNavigation';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { resetHistoryThumbnailSchedulerForTest } from './historyThumbnailScheduler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  createFullCanvasCompactSelectionMask,
  createLazySelectionImageData,
} from '@/stores/compactSelectionMask';
import { trackSelectionCommit, waitForCanvasEdits } from './canvasEditOrder';
import { requestClear, replayClear } from './clearSelectionRuntime';

function dispatch() {
  const command = getCommandDefinitionById('layer.deleteOrClearSelection')!;
  command.run({
    trigger: 'shortcut' as const,
    event: null,
    runtimeState: {
      activeContexts: ['tool' as const],
      isEditableTarget: false,
      isComposing: false,
      panelActive: false,
      modalActive: false,
      paletteActive: false,
      target: null,
      event: null,
    },
    setPaletteOpen: vi.fn(),
  });
}

describe('Delete selection', () => {
  beforeEach(() => {
    useDocumentStore.setState({
      width: 4,
      height: 4,
      activeLayerId: 'a',
      selectedLayerIds: ['a'],
      layers: [
        {
          id: 'a',
          name: 'A',
          type: 'raster',
          locked: false,
          visible: true,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
    });
    useSelectionStore.setState({
      selectionMaskBuildId: 1,
      selectionMaskPending: false,
      hasSelection: true,
      selectionMask: createLazySelectionImageData(createFullCanvasCompactSelectionMask(4, 4)),
    });
    useHistoryStore.getState().clear();
    return () => {
      resetHistoryThumbnailSchedulerForTest();
      detach?.();
      vi.unstubAllGlobals();
    };
  });
  function setup() {
    const renderer = new LayerRenderer(4, 4);
    const layer = renderer.createLayer('a');
    const runtime = {
      layerRendererRef: { current: renderer },
      markLayerDirty: vi.fn(),
      compositeAndRender: vi.fn(),
      updateThumbnail: vi.fn(),
    };
    const remove = vi.fn();
    const detachDocument = registerDocumentActions((action) =>
      action.type === 'selection.clear' ? requestClear(runtime, action.target) : undefined
    );
    const detachStack = registerStackActions(async (action) => {
      remove(action);
      return true;
    });
    detach = () => {
      detachDocument();
      detachStack();
    };
    return { runtime, layer, remove };
  }
  it.each(['layer', 'mask', 'readback'])(
    'rejects a fill after a change to %s during readback',
    async (reason) => {
      const { runtime } = setup();
      const revision = documentTarget().expectedRevision;
      const getPixels = vi.spyOn(runtime.layerRendererRef.current, 'getLayerImageData');
      const result = await requestFill(
        {
          ...runtime,
          syncGpuLayerForHistory: async () => {
            if (reason === 'layer') useDocumentStore.setState({ activeLayerId: 'other' });
            if (reason === 'mask') useSelectionStore.getState().deselectAll();
            return true;
          },
          hasPendingGpuCpuSyncTiles: () => reason === 'readback',
        },
        '#112233'
      );
      expect(result).toBe(false);
      expect(documentTarget().expectedRevision).toBe(revision);
      expect(documentWriteActive()).toBe(false);
      expect(getPixels).not.toHaveBeenCalled();
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    }
  );
  it('restores fill pixels on failed history publication', async () => {
    const { runtime, layer } = setup();
    const fillRect = vi.fn();
    Object.defineProperty(layer, 'ctx', { value: { fillRect } });
    useSelectionStore.getState().deselectAll();
    const renderer = runtime.layerRendererRef.current;
    const before = new ImageData(4, 4);
    vi.spyOn(renderer, 'getLayerImageData').mockReturnValue(before);
    const restore = vi.spyOn(renderer, 'setLayerImageData').mockImplementation(() => {});
    const fail = vi.spyOn(useHistoryStore.getState(), 'pushStroke').mockImplementation(() => {
      throw Error('injected');
    });
    try {
      await expect(requestFill(runtime, '#112233')).rejects.toThrow('injected');
      expect(fillRect).toHaveBeenCalledWith(0, 0, 4, 4);
      expect(restore).toHaveBeenCalledWith('a', before);
      expect(documentWriteActive()).toBe(false);
    } finally {
      fail.mockRestore();
    }
  });
  it('stages only intersecting changed tiles across two rows without mutating the snapshot', () => {
    const source = new ImageData(1026, 2);
    source.data.fill(255);
    const tiles = stageBinaryTiles(
      source,
      { x: 511, y: 511, width: 1026, height: 2 },
      512,
      (x, y) => (x === 511 && y === 511) || (x === 1536 && y === 512)
    );
    expect(tiles.map((t) => [t.x, t.y])).toEqual([
      [511, 511],
      [1536, 512],
    ]);
    expect(tiles.every((t) => t.image.data.every((v) => v === 0))).toBe(true);
    expect(source.data.every((v) => v === 255)).toBe(true);
  });
  it('holds one writer across readback, then invalidates a save prepared against the prior commit', async () => {
    const { runtime } = setup();
    const snapshot = documentTarget();
    const target = {
      ...snapshot,
      layerId: 'a',
      selectionGeneration: 1,
      expectedSelectionRevision: null,
    };
    const syncGpuLayerForHistory = async () => {
      expect(documentWriteActive()).toBe(true);
      expect(prepareWrite(target, () => true)).toBeNull();
      expect(committedSnapshotCurrent(snapshot)).toBe(false);
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
      return true;
    };
    expect(await requestClear({ ...runtime, syncGpuLayerForHistory })).toBe(true);
    expect(documentWriteActive()).toBe(false);
    expect(committedSnapshotCurrent(snapshot)).toBe(false);
    expect(documentTarget().expectedRevision).toBe(snapshot.expectedRevision + 1);
    expect(prepareWrite(target, () => true)).toBeNull();
  });
  it.each(['device', 'other layer', 'selection generation'])(
    'aborts stale %s at CPU readback and allows a fresh CPU transaction',
    async (kind) => {
      const { runtime } = setup();
      const snapshot = documentTarget();
      const syncGpuLayerForHistory = async () => {
        if (kind === 'device') invalidateDocumentDevice();
        if (kind === 'other layer') markLayerContentChanged('b');
        if (kind === 'selection generation')
          useSelectionStore.setState({ selectionMaskBuildId: 2 });
        return true;
      };
      expect(await requestClear({ ...runtime, syncGpuLayerForHistory })).toBe(false);
      expect(documentTarget().expectedRevision).toBe(snapshot.expectedRevision);
      expect(documentWriteActive()).toBe(false);
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
      expect(await requestClear(runtime)).toBe(true);
    }
  );
  it('rejects a clear during a stroke without settling the stroke', async () => {
    const { runtime } = setup();
    const finish = vi.fn();
    notePaintStrokeActive(true);
    try {
      expect(
        await requestClear({
          ...runtime,
          clearRuntime: { finish, busy: () => true, upload: vi.fn() },
        })
      ).toBe(false);
      expect(finish).not.toHaveBeenCalled();
    } finally {
      notePaintStrokeActive(false);
    }
  });
  it('restores the original region on history publication failure and preserves redo', async () => {
    const { runtime, layer } = setup();
    const renderer = runtime.layerRendererRef.current;
    const history = useHistoryStore.getState();
    expect(await requestClear(runtime)).toBe(true);
    history.undo();
    const redo = useHistoryStore.getState().redoStack;
    const before = new ImageData(4, 4);
    before.data.fill(170);
    const clearRect = vi.fn();
    Object.defineProperty(layer, 'ctx', { value: { clearRect } });
    const changed = vi.spyOn(layer, 'hasAllocatedCanvas').mockReturnValue(true);
    vi.spyOn(renderer, 'getLayerImageData').mockReturnValue(before);
    const restore = vi.spyOn(renderer, 'setLayerImageData').mockImplementation(() => {});
    const fail = vi.spyOn(useHistoryStore.getState(), 'pushStroke').mockImplementation(() => {
      throw Error('history budget');
    });
    const revision = documentTarget().expectedRevision;
    try {
      await expect(requestClear(runtime)).rejects.toThrow('history budget');
      expect(clearRect).toHaveBeenCalledWith(0, 0, 4, 4);
      expect(restore).toHaveBeenCalledWith('a', before, 0, 0);
      expect(useHistoryStore.getState().redoStack).toBe(redo);
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
      expect(documentTarget().expectedRevision).toBe(revision);
      expect(documentWriteActive()).toBe(false);
    } finally {
      fail.mockRestore();
      changed.mockRestore();
    }
  });
  it('never retargets an explicit request across an earlier queued clear or a replaced document', async () => {
    const { runtime } = setup();
    const selection = useSelectionStore.getState();
    const target = {
      ...documentTarget(),
      layerId: 'a',
      selectionGeneration: selection.selectionMaskBuildId,
      expectedSelectionRevision: selection.selectionMaskRevision,
    };
    const finish = vi.fn();
    const explicit = { ...runtime, clearRuntime: { finish, busy: () => false, upload: vi.fn() } };
    const first = requestClear(runtime);
    const stale = requestClear(explicit, target);
    expect(await Promise.all([first, stale])).toEqual([true, false]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    const previous = { ...target, ...documentTarget() };
    bumpDocumentSessionEpoch();
    expect(await requestClear(explicit, previous)).toBe(false);
    expect(finish).not.toHaveBeenCalled();
  });
  it('rolls back all written tiles when a later tile fails before history publication', async () => {
    const { runtime } = setup();
    const width = 1025;
    const renderer = new LayerRenderer(width, 1);
    const layer = renderer.createLayer('a');
    useDocumentStore.setState({ width, height: 1 });
    const selectionMask = new ImageData(width, 1);
    selectionMask.data[3] = selectionMask.data[width * 4 - 1] = 255;
    useSelectionStore.setState({ selectionMask });
    const before = new ImageData(width, 1);
    before.data.fill(255);
    vi.spyOn(layer, 'hasAllocatedCanvas').mockReturnValue(true);
    vi.spyOn(renderer, 'getLayerImageData').mockReturnValue(before);
    const write = vi
      .spyOn(renderer, 'setLayerImageData')
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw Error('tile write');
      })
      .mockImplementation(() => {});
    await expect(
      requestClear({ ...runtime, layerRendererRef: { current: renderer } })
    ).rejects.toThrow('tile write');
    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenLastCalledWith('a', before, 0, 0);
    expect(before.data.every((v) => v === 255)).toBe(true);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(documentWriteActive()).toBe(false);
  });
  it('does not delete a layer or use a stale mask during a failed build', async () => {
    const { runtime, remove } = setup();
    useSelectionStore.setState({ hasSelection: false, selectionMaskPending: true });
    dispatch();
    useSelectionStore.setState({ hasSelection: true, selectionMaskPending: false });
    await waitForCanvasEdits(runtime.layerRendererRef);
    expect(remove).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    useSelectionStore.setState({ hasSelection: false, selectionMask: null });
    dispatch();
    expect(remove).toHaveBeenCalledWith({ type: 'layer.delete', ids: ['a'] });
  });
  it('queues both clears on an unallocated layer and keeps the top entry on failed replay', async () => {
    const { runtime, layer } = setup();
    dispatch();
    dispatch();
    await waitForCanvasEdits(runtime.layerRendererRef);
    const state = useHistoryStore.getState();
    expect(state.undoStack).toHaveLength(2);
    expect(state.undoStack[1]).toMatchObject({
      entryId: expect.stringMatching(/^clear-selection-/),
      snapshotRegion: { x: 0, y: 0, width: 4, height: 4 },
    });
    expect(layer.hasAllocatedCanvas?.()).toBe(false);
    expect(
      await replayClear({ ...runtime, hasPendingGpuCpuSyncTiles: () => true }, 'undo', state.undo)
    ).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(2);
    expect(useDocumentStore.getState().isDirty).toBe(true);
  });
  it('rejects a replaced layer during synchronization', async () => {
    const { runtime } = setup();
    expect(
      await requestClear({
        ...runtime,
        syncGpuLayerForHistory: async () => {
          runtime.layerRendererRef.current.createLayer('a');
          return true;
        },
      })
    ).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it('orders Delete, undo, redo and timeline jumps without dropping an empty clear', async () => {
    const { runtime } = setup();
    const { undo, redo } = useHistoryStore.getState();
    const write = vi
      .spyOn(runtime.layerRendererRef.current, 'setLayerImageData')
      .mockImplementation(() => {});
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        ...runtime,
        undo,
        redo,
        layers: useDocumentStore.getState().layers,
        updateThumbnailWithSize: vi.fn(),
      })
    );
    dispatch();
    const undoing = result.current.handleUndo();
    const redoing = result.current.handleRedo();
    const jumping = result.current.jumpToHistoryIndex(-1);
    expect(await Promise.all([undoing, redoing, jumping])).toEqual([true, true, true]);
    expect(write).toHaveBeenCalledTimes(3);
    expect(useHistoryStore.getState().redoStack).toHaveLength(1);
  });
  it('keeps a pending Delete ahead of layer property undo and restores idle synchronous redo', async () => {
    const { runtime } = setup();
    const { undo, redo, pushLayerProps } = useHistoryStore.getState();
    pushLayerProps([
      {
        layerId: 'a',
        beforeOpacity: 55,
        afterOpacity: 100,
        beforeBlendMode: 'multiply',
        afterBlendMode: 'normal',
      },
    ]);
    vi.spyOn(runtime.layerRendererRef.current, 'setLayerImageData').mockImplementation(() => {});
    let busy = false;
    const finish = vi.fn(async () => {
      busy = false;
    });
    const { result } = renderHook(() =>
      useLayerHistoryNavigation({
        ...runtime,
        clearRuntime: { finish, busy: () => busy, upload: () => false },
        undo,
        redo,
        layers: useDocumentStore.getState().layers,
        updateThumbnailWithSize: vi.fn(),
      })
    );
    const current = () => useDocumentStore.getState().layers[0];
    dispatch();
    const undoClear = result.current.handleUndo();
    expect(current()?.opacity).toBe(100);
    expect(await undoClear).toBe(true);
    expect(useHistoryStore.getState().redoStack[0]?.type).toBe('stroke');
    expect(current()?.opacity).toBe(100);
    const undoProps = result.current.handleUndo();
    expect(current()).toMatchObject({ opacity: 55, blendMode: 'multiply' });
    const redoProps = result.current.handleRedo();
    expect(current()).toMatchObject({ opacity: 100, blendMode: 'normal' });
    expect(await Promise.all([undoProps, redoProps])).toEqual([true, true]);
    expect(finish).toHaveBeenCalledTimes(1);

    busy = true;
    const queuedUndo = result.current.handleUndo();
    expect(current()?.opacity).toBe(100);
    expect(await queuedUndo).toBe(true);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(current()?.opacity).toBe(55);
  });

  it('cancels a clear on session replacement even if layer IDs are reused', async () => {
    const { runtime } = setup();
    dispatch();
    bumpDocumentSessionEpoch();
    await waitForCanvasEdits(runtime.layerRendererRef);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });
  it.each(['new', 'add', 'subtract', 'intersect'] as const)(
    'only clears the completed %s build after its auto-fill finalizer',
    async (selectionMode) => {
      const { runtime, remove } = setup();
      const id = 74;
      useSelectionStore.setState({
        selectionMode,
        selectionMaskPending: true,
        selectionMaskBuildId: id,
        hasSelection: selectionMode !== 'new',
      });
      let release!: () => void;
      trackSelectionCommit(
        id,
        new Promise<void>((resolve) => {
          release = resolve;
        })
      );
      dispatch();
      useSelectionStore.setState({
        selectionMaskPending: false,
        hasSelection: true,
        completedMaskBuildId: id,
      });
      await Promise.resolve();
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
      release();
      await waitForCanvasEdits(runtime.layerRendererRef);
      expect(useHistoryStore.getState().undoStack).toHaveLength(1);
      expect(remove).not.toHaveBeenCalled();
    }
  );

  it('rejects a replaced alpha selection instead of deleting the layer', async () => {
    const { runtime, remove } = setup();
    const { requestId } = useSelectionStore.getState().beginLayerAlphaSelection();
    dispatch();
    useSelectionStore.getState().selectAll(4, 4);
    expect(useSelectionStore.getState().selectionMaskBuildId).not.toBe(requestId);
    await waitForCanvasEdits(runtime.layerRendererRef);
    expect(remove).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it.each(['layer', 'lock', 'size', 'mask'] as const)(
    'rejects a changed %s after readback',
    async (kind) => {
      const { runtime } = setup();
      const syncGpuLayerForHistory = async () => {
        if (kind === 'layer') useDocumentStore.setState({ activeLayerId: 'b' });
        if (kind === 'lock') useDocumentStore.getState().toggleLayerLock('a');
        if (kind === 'size') useDocumentStore.setState({ width: 5 });
        if (kind === 'mask') useSelectionStore.getState().selectAll(4, 4);
        return true;
      };
      expect(await requestClear({ ...runtime, syncGpuLayerForHistory })).toBe(false);
      expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    }
  );

  it('uses the landed Move mask and skips CPU readback on a successful GPU write', async () => {
    const { runtime } = setup();
    const mask = createLazySelectionImageData(createFullCanvasCompactSelectionMask(4, 4));
    const sync = vi.fn();
    const commit = vi.fn(() => [{ x: 0, y: 0 }]);
    expect(
      await requestClear({
        ...runtime,
        onBeforeCanvasMutation: () => useSelectionStore.setState({ selectionMask: mask }),
        syncGpuLayerForHistory: sync,
        clearRuntime: { commit, finish: async () => {}, busy: () => false, upload: vi.fn() },
      })
    ).toBe(true);
    expect(commit.mock.calls[0]).toEqual([expect.objectContaining({ mask })]);
    expect(sync).not.toHaveBeenCalled();
    expect(runtime.markLayerDirty).not.toHaveBeenCalled();
  });

  it('restores GPU pixels and keeps the entry when a required CPU replay sync fails', async () => {
    const { runtime } = setup();
    const entryId = 'clear-selection-sync';
    const history = useHistoryStore.getState();
    history.pushStroke({ layerId: 'a', entryId, snapshotMode: 'gpu' });
    const replay = vi.fn(() => ({ tiles: [{ x: 0, y: 0 }], sync: true }));
    let attempts = 0;
    const target = {
      ...runtime,
      clearRuntime: { replay, busy: () => false, finish: async () => {}, upload: () => false },
      hasPendingGpuCpuSyncTiles: () => attempts === 1,
      syncGpuLayerForHistory: async () => ++attempts > 1,
    };
    expect(await replayClear(target, 'undo', history.undo)).toBe(false);
    expect(replay).toHaveBeenNthCalledWith(2, 'a', entryId, 'redo');
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().redoStack).toHaveLength(0);
    expect(await replayClear(target, 'undo', history.undo)).toBe(true);
    expect(useHistoryStore.getState().redoStack).toHaveLength(1);
  });

  it('never retries a failed GPU transaction on stale CPU pixels', async () => {
    const { runtime } = setup();
    const sync = vi.fn();
    await expect(
      requestClear({
        ...runtime,
        syncGpuLayerForHistory: sync,
        clearRuntime: {
          finish: async () => {},
          busy: () => false,
          upload: vi.fn(),
          commit: () => {
            throw Error('post submit');
          },
        },
      })
    ).rejects.toThrow('post submit');
    expect(sync).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(await requestClear(runtime)).toBe(true);
  });

  it('checks the lock before synchronization or anchoring', async () => {
    const { runtime } = setup();
    useDocumentStore.setState({
      layers: useDocumentStore.getState().layers.map((layer) => ({ ...layer, locked: true })),
    });
    const sync = vi.fn(),
      before = vi.fn();
    expect(
      await requestClear({
        ...runtime,
        onBeforeCanvasMutation: before,
        syncGpuLayerForHistory: sync,
      })
    ).toBe(false);
    expect(sync).not.toHaveBeenCalled();
    expect(before).not.toHaveBeenCalled();
  });
});
