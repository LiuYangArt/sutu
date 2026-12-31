import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { clearFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { markLayerContentChanged } from '@/stores/canvasContentActivity';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useFreeTransformTool } from '../useFreeTransformTool';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
  hasMaterializedSelectionImageData,
} from '@/stores/compactSelectionMask';

beforeEach(() => {
  clearFloatingSelectionSession();
  useHistoryStore.getState().clear();
  useDocumentStore.setState({
    width: 64,
    height: 64,
    activeLayerId: 'a',
    selectedLayerIds: ['a', 'b'],
    layers: ['a', 'b'].map((id) => ({
      id,
      name: id,
      type: 'raster' as const,
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal' as const,
      isBackground: false,
    })),
  });
});
afterEach(() => {
  useSelectionStore.getState().deselectAll();
  vi.restoreAllMocks();
});
function setup(wait: (id: string) => Promise<void> | void) {
  const bounds = { x: 14, y: 9, width: 6, height: 6 };
  const compact = createCompactSelectionMask(64, 64, bounds, new Uint8Array(36).fill(255));
  const mask = createLazySelectionImageData(compact);
  useSelectionStore.getState().applySnapshot({
    hasSelection: true,
    bounds,
    selectionMask: mask,
    selectionMaskPending: false,
    selectionPath: [
      [
        { x: 2, y: 2 },
        { x: 31, y: 2 },
        { x: 31, y: 42 },
        { x: 2, y: 42 },
      ],
    ],
    marchingAntsOutline: null,
  });
  const handles = new Map(['a', 'b'].map((id) => [id, { id }]));
  const renderer = {
    getLayer: (id: string) => handles.get(id),
    getLayerImageData: vi.fn(() => new ImageData(64, 64)),
    setLayerImageData: vi.fn(),
  };
  const commit = vi.fn(async () => false);
  const layerRendererRef = { current: renderer as unknown as LayerRenderer };
  const tool = renderHook(() =>
    useFreeTransformTool({
      width: 64,
      height: 64,
      scale: 1,
      currentTool: 'brush',
      setTool: vi.fn(),
      activeLayerId: 'a',
      selectedLayerIds: ['a', 'b'],
      layers: useDocumentStore.getState().layers,
      layerRendererRef,
      gpuDisplayActive: true,
      readOnlyPreview: true,
      gpuTransformPipelineV1Enabled: true,
      gpuTransformWarpV1Enabled: true,
      renderGpuTransformPreview: () => true,
      clearGpuTransformPreview: vi.fn(),
      commitGpuTransform: commit,
      preparePendingSource: wait,
      compositeAndRender: vi.fn(),
      markLayerDirty: vi.fn(),
      updateThumbnail: vi.fn(),
    })
  );
  act(() => {
    expect(tool.result.current.openSession()).toBe(true);
  });
  expect(tool.result.current.displayBounds).toEqual(bounds);
  return { tool, handles, renderer, commit, mask };
}
it.each(['replace', 'lock', 'hide', 'write', 'remove'])(
  'blocks a stale multi-layer fallback after %s during second synchronization',
  async (reason) => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sync = vi.fn((id: string) => (id === 'b' ? gate : undefined));
    const { tool, handles, renderer, commit, mask } = setup(sync);
    act(() => {
      tool.result.current.updateProperties({ x: 35 });
    });
    await act(async () => {
      const pending = tool.result.current.commitSession();
      expect(sync.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
      if (reason === 'replace') handles.set('b', { id: 'b' });
      if (reason === 'remove') handles.delete('b');
      if (reason === 'write') markLayerContentChanged('a');
      if (reason === 'lock' || reason === 'hide')
        useDocumentStore.setState({
          layers: useDocumentStore
            .getState()
            .layers.map((l) =>
              l.id === 'b' ? { ...l, locked: reason === 'lock', visible: reason !== 'hide' } : l
            ),
        });
      resume();
      expect(await pending).toBe(false);
    });
    expect(commit).not.toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(renderer.getLayerImageData).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(hasMaterializedSelectionImageData(mask)).toBe(false);
  }
);
it('cancels and repeatedly applies a read-only identity without CPU materialization or history', async () => {
  const { tool, renderer, mask, commit } = setup(() => undefined);
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      expect(await tool.result.current.commitSession()).toBe(true);
    });
    act(() => {
      expect(tool.result.current.openSession()).toBe(true);
    });
  }
  act(() => {
    tool.result.current.updateProperties({ x: 34 });
    expect(tool.result.current.cancelSession()).toBe(true);
  });
  expect(commit).not.toHaveBeenCalled();
  expect(renderer.getLayerImageData).not.toHaveBeenCalled();
  expect(renderer.setLayerImageData).not.toHaveBeenCalled();
  expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  expect(hasMaterializedSelectionImageData(mask)).toBe(false);
});
