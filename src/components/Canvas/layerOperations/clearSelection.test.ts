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
import { waitForCanvasEdits } from './canvasEditOrder';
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
    vi.stubGlobal('__canvasClearSelection', () => requestClear(runtime));
    vi.stubGlobal('__canvasRemoveLayer', remove);
    return { runtime, layer, remove };
  }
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
    expect(remove).toHaveBeenCalledWith('a');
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
  it('cancels a clear on session replacement even if layer IDs are reused', async () => {
    const { runtime } = setup();
    dispatch();
    bumpDocumentSessionEpoch();
    await waitForCanvasEdits(runtime.layerRendererRef);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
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
