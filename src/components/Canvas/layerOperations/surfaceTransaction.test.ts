import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useHistoryStore } from '@/stores/history';
import { useDocumentStore } from '@/stores/document';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import {
  documentTarget,
  documentNeedsRecovery,
  documentWriteActive,
  invalidateDocumentDevice,
  committedSnapshotCurrent,
} from '@/document/transactions';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { clearWholeLayer, resizeSurface, replayResize } from './surfaceTransaction';
const options = {
  width: 3,
  height: 2,
  anchor: 'center',
  scaleContent: false,
  resampleMode: 'nearest',
  extensionColor: '#ffffff',
} as const;
function fixture() {
  const image = new ImageData(4, 4);
  const renderer = {
    getLayerImageData: vi.fn(() => image),
    setLayerImageData: vi.fn(),
    resizeWithOptions: vi.fn(),
    resize: vi.fn(),
    clearLayer: vi.fn(),
  };
  const runtime = {
    layerRendererRef: { current: renderer as unknown as LayerRenderer },
    markLayerDirty: vi.fn(),
    compositeAndRender: vi.fn(),
    updateThumbnail: vi.fn(),
    updateThumbnailWithSize: vi.fn(),
    resizeGpuCanvasAndUploadLayers: vi.fn(),
    syncGpuLayerForHistory: vi.fn(async () => true),
  };
  return { runtime, renderer, image };
}
beforeEach(() => {
  bumpDocumentSessionEpoch();
  useHistoryStore.getState().clear();
  useDocumentStore.setState({
    width: 4,
    height: 4,
    layers: ['a', 'b'].map((id) => ({
      id,
      name: id,
      type: 'raster',
      locked: false,
      opacity: 100,
      visible: true,
      blendMode: 'normal',
    })),
    activeLayerId: 'a',
    isDirty: false,
    layerSwitchLockedLayerId: null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  bumpDocumentSessionEpoch();
});
it.each(['switch', 'device', 'lock'])('rejects crossed %s during sync', async (mode) => {
  const { runtime, renderer } = fixture();
  const origin = documentTarget();
  const pending = resizeSurface(runtime, options);
  expect(committedSnapshotCurrent(origin)).toBe(false);
  if (mode === 'switch') bumpDocumentSessionEpoch();
  if (mode === 'device') invalidateDocumentDevice();
  if (mode === 'lock') useDocumentStore.setState({ layerSwitchLockedLayerId: 'a' });
  expect(await pending).toBe(false);
  expect(renderer.resizeWithOptions).not.toHaveBeenCalled();
  expect(documentWriteActive()).toBe(false);
});
it('does not clear another document reusing the target layer', async () => {
  const { runtime, renderer } = fixture();
  const pending = clearWholeLayer(runtime, 'a', '#ffffff');
  bumpDocumentSessionEpoch();
  expect(await pending).toBe(false);
  expect(renderer.clearLayer).not.toHaveBeenCalled();
});
it.each(['clear', 'resize'])('restores pixels on %s publication failure', async (mode) => {
  const { runtime, renderer, image } = fixture();
  runtime.compositeAndRender.mockImplementationOnce(() => {
    throw Error('publish');
  });
  await expect(
    mode === 'clear' ? clearWholeLayer(runtime, 'a', '#fff') : resizeSurface(runtime, options)
  ).rejects.toThrow('publish');
  expect(renderer.setLayerImageData).toHaveBeenCalledWith('a', image);
  expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  expect(useDocumentStore.getState()).toMatchObject({ width: 4, height: 4, isDirty: false });
  expect(documentWriteActive()).toBe(false);
});
it('keeps the cursor on partial resize undo and blocks uncertain rollback', async () => {
  const { runtime, renderer } = fixture();
  expect(await resizeSurface(runtime, options)).toBe(true);
  renderer.getLayerImageData.mockReturnValue(new ImageData(3, 2));
  renderer.setLayerImageData
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw Error('second');
    });
  await expect(replayResize(runtime, 'undo')).rejects.toThrow('second');
  expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  expect(useDocumentStore.getState().width).toBe(3);
  expect(documentWriteActive()).toBe(false);
  renderer.setLayerImageData.mockImplementation(() => {
    throw Error('rollback');
  });
  await expect(replayResize(runtime, 'undo')).rejects.toThrow('rollback');
  expect(documentNeedsRecovery()).toBe(true);
});
