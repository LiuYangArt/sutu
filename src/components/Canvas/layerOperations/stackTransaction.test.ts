import { expect, it, vi, beforeEach, afterEach } from 'vitest';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import {
  committedSnapshotCurrent,
  documentTarget,
  documentWriteActive,
  invalidateDocumentDevice,
} from '@/document/transactions';
import { editStack, replayStack } from './stackTransaction';
vi.mock('@/document/layerRecovery', () => ({
  layerPreviewActive: () => false,
  requestRecoveryCheckpoint: vi.fn(),
}));
const ids = () => useDocumentStore.getState().layers.map((l) => l.id);
const remove = { type: 'layer.delete' as const, ids: ['a', 'b', 'c'] };
beforeEach(() => {
  bumpDocumentSessionEpoch();
  const layers = ['a', 'b', 'c', 'd'].map(
    (id): Layer => ({
      id,
      name: id,
      locked: id === 'c',
      visible: true,
      opacity: 100,
      type: 'raster',
      blendMode: 'normal',
    })
  );
  useDocumentStore.setState({
    layers,
    width: 4,
    height: 4,
    activeLayerId: 'b',
    selectedLayerIds: ['a', 'b'],
  });
  useHistoryStore.setState({ undoStack: [], redoStack: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
});
function setup(sync = async () => true) {
  const pixels = new Map(ids().map((id) => [id, new ImageData(4, 4)]));
  const renderer = {
    getLayer: (id: string) => pixels.get(id),
    getLayerImageData: (id: string) => pixels.get(id),
    createLayer: (id: string) => pixels.set(id, new ImageData(4, 4)),
    removeLayer: (id: string) => pixels.delete(id),
    setLayerImageData: (id: string, data: ImageData) => pixels.set(id, data),
    setLayerOrder: vi.fn(),
  };
  const runtime = {
    layerRendererRef: { current: renderer },
    syncGpuLayerForHistory: sync,
    compositeAndRender: vi.fn(),
    markLayerDirty: vi.fn(),
    updateThumbnail: vi.fn(),
  } as unknown as Parameters<typeof editStack>[0];
  return { pixels, runtime };
}
it('replays multi-delete atomically with pixels, selection and locked layers intact', async () => {
  const { pixels, runtime } = setup();
  const b = pixels.get('b');
  expect(await editStack(runtime, remove)).toBe(true);
  expect(ids()).toEqual(['c', 'd']);
  expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  expect(await replayStack(runtime, 'undo')).toBe(true);
  expect(pixels.get('b')).toBe(b);
  expect(useDocumentStore.getState().selectedLayerIds).toEqual(['a', 'b']);
  expect(await replayStack(runtime, 'redo')).toBe(true);
  expect(ids()).toEqual(['c', 'd']);
  expect(documentTarget().expectedRevision).toBe(3);
});
it.each(['document', 'device', 'selection'])(
  'refuses stale %s after asynchronous readback',
  async (reason) => {
    let resume!: () => void;
    const { runtime } = setup(
      () =>
        new Promise<boolean>((resolve) => {
          resume = () => resolve(true);
        })
    );
    const before = documentTarget();
    const work = editStack(runtime, remove);
    await vi.waitFor(() => expect(documentWriteActive()).toBe(true));
    expect(committedSnapshotCurrent(before)).toBe(false);
    if (reason === 'document') bumpDocumentSessionEpoch();
    else if (reason === 'device') invalidateDocumentDevice();
    else useSelectionStore.setState((s) => ({ selectionMaskBuildId: s.selectionMaskBuildId + 1 }));
    resume();
    expect(await work).toBe(false);
    expect(documentWriteActive()).toBe(false);
    expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  }
);
it('rolls back pixels, metadata and history if publication throws', async () => {
  const { runtime, pixels } = setup();
  const before = new Map(pixels);
  vi.spyOn(useHistoryStore.getState(), 'pushStack').mockImplementation(() => {
    throw Error('injected');
  });
  await expect(editStack(runtime, remove)).rejects.toThrow('injected');
  expect(pixels).toEqual(before);
  expect(ids()).toEqual([...before.keys()]);
  expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  expect(documentTarget().expectedRevision).toBe(0);
  expect(documentWriteActive()).toBe(false);
});
