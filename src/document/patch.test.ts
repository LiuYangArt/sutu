import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stagePlacement, type Placement } from './patch';
import { documentTarget, documentWriteActive } from './transactions';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import { requestPlacement } from '@/components/Canvas/layerOperations/placeImage';
import type { LayerRenderer } from '@/utils/layerRenderer';
const blue = [0, 0, 255, 255];
const red = [255, 0, 0, 255];
const data = (w: number, h: number, pixels: number[]) =>
  new ImageData(new Uint8ClampedArray(pixels), w, h);
function patch(): Placement {
  const s = useSelectionStore.getState();
  return {
    target: {
      ...documentTarget(),
      layerId: 'a',
      selectionGeneration: s.selectionMaskBuildId,
      expectedSelectionRevision: s.selectionMaskRevision,
      authorized: () => true,
    },
    region: { x: 3, y: 2, width: 3, height: 1 },
    image: { width: 1, height: 1, rgba: new Uint8Array(red) },
    mask: new Uint8Array([0, 128, 255]),
    policy: 'cover',
  };
}
describe('selected image placement', () => {
  beforeEach(() => {
    useDocumentStore.setState({
      width: 8,
      height: 8,
      layers: [
        {
          id: 'a',
          name: 'A',
          type: 'raster',
          opacity: 100,
          visible: true,
          locked: false,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'a',
    });
    useSelectionStore.getState().selectAll(8, 8);
    useHistoryStore.getState().clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('applies feather alpha once and never mutates the source', () => {
    const original = data(3, 1, [...blue, ...blue, ...blue]);
    const p = patch();
    expect([...stagePlacement(original, p)!.data]).toEqual([...blue, 128, 0, 127, 255, ...red]);
    expect([...original.data]).toEqual([...blue, ...blue, ...blue]);
    p.image.rgba.fill(0);
    expect([...stagePlacement(original, p)!.data]).toEqual([...blue, 0, 0, 255, 127, 0, 0, 0, 0]);
  });
  it('centers fit, rejects mismatches and suppresses no-op history', () => {
    const original = data(3, 1, [...blue, ...blue, ...blue]);
    const p = patch();
    p.policy = 'reject';
    expect(() => stagePlacement(original, p)).toThrow('SIZE_MISMATCH');
    p.policy = 'fit';
    expect([...stagePlacement(original, p)!.data]).toEqual([...blue, 128, 0, 127, 255, ...blue]);
    p.image.rgba.set(blue);
    expect(stagePlacement(original, p)).toBeNull();
  });
  it.each(['history', 'revoked', 'concurrent'])('rolls back or refuses %s', async (reason) => {
    const before = data(3, 1, [...blue, ...blue, ...blue]),
      p = patch();
    const layer = {};
    const write = vi.fn();
    const renderer = {
      getLayer: () => layer,
      getLayerImageData: () => before,
      setLayerImageData: write,
    } as unknown as LayerRenderer;
    const r = {
      layerRendererRef: { current: renderer },
      markLayerDirty: vi.fn(),
      updateThumbnail: vi.fn(),
      compositeAndRender: vi.fn(),
      syncGpuLayerForHistory: async () => {
        if (reason === 'concurrent') useSelectionStore.getState().deselectAll();
        return true;
      },
    };
    if (reason === 'concurrent') expect(await requestPlacement(r, p)).toBe(false);
    else {
      if (reason === 'revoked') p.target.authorized = () => write.mock.calls.length === 0;
      else
        vi.spyOn(useHistoryStore.getState(), 'pushStroke').mockImplementation(() => {
          throw Error('history');
        });
      await expect(requestPlacement(r, p)).rejects.toThrow(
        reason === 'history' ? 'history' : 'STALE_SNAPSHOT'
      );
      expect(write).toHaveBeenLastCalledWith('a', before, 3, 2);
    }
    expect(documentWriteActive()).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(documentTarget().expectedRevision).toBe(p.target.expectedRevision);
    expect(r.markLayerDirty).not.toHaveBeenCalled();
  });
});
