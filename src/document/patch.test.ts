import { uploadPlacement } from '@/components/Canvas/layerOperations/placementTiles';
import { getCanvasDirtyTileSnapshot, resetCanvasDirtyTiles } from '@/stores/canvasDirtyTiles';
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
  it('uploads only touched 512 tiles on an 8192 canvas and preserves fallback', () => {
    resetCanvasDirtyTiles();
    const upload = vi.fn(() => true),
      markLayerDirty = vi.fn();
    const runtime = {
      clearRuntime: { upload } as unknown as Parameters<typeof uploadPlacement>[2]['clearRuntime'],
      markLayerDirty,
    };
    const r = { x: 4095, y: 4095, width: 2, height: 2 };
    uploadPlacement('a', r, runtime, true);
    expect(upload).toHaveBeenCalledWith(
      'a',
      [
        { x: 7, y: 7 },
        { x: 8, y: 7 },
        { x: 7, y: 8 },
        { x: 8, y: 8 },
      ],
      true
    );
    expect(getCanvasDirtyTileSnapshot().a).toHaveLength(4);
    expect(markLayerDirty).not.toHaveBeenCalled();
    upload.mockReturnValue(false);
    uploadPlacement('a', r, runtime);
    expect(markLayerDirty).toHaveBeenCalledWith('a');
    resetCanvasDirtyTiles();
  });
  it.each(['history', 'revoked'])('rolls back a new layer with opacity on %s', async (reason) => {
    const layer = {},
      removeLayer = vi.fn(),
      setLayerImageData = vi.fn();
    const renderer = {
      getLayer: () => layer,
      createLayer: vi.fn(),
      removeLayer,
      setLayerOrder: vi.fn(),
      setLayerImageData,
    } as unknown as LayerRenderer;
    const runtime = {
      layerRendererRef: { current: renderer },
      markLayerDirty: vi.fn(),
      compositeAndRender: vi.fn(),
      updateThumbnail: vi.fn(),
    };
    const p = {
      ...patch(),
      newLayer: true,
      layerOpacity: 43,
      grantLive: () => reason !== 'revoked' || useHistoryStore.getState().undoStack.length === 0,
    };
    if (reason === 'history')
      vi.spyOn(useHistoryStore.getState(), 'pushAddLayer').mockImplementation(() => {
        throw Error('history');
      });
    await expect(requestPlacement(runtime, p)).rejects.toThrow(
      reason === 'history' ? 'history' : 'STALE_SNAPSHOT'
    );
    expect(removeLayer).toHaveBeenCalledOnce();
    expect(useDocumentStore.getState().layers.map((l) => l.id)).toEqual(['a']);
    expect(useDocumentStore.getState().activeLayerId).toBe('a');
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(documentWriteActive()).toBe(false);
    expect(documentTarget().expectedRevision).toBe(p.target.expectedRevision);
    expect(runtime.markLayerDirty).not.toHaveBeenCalled();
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

it('pins v1 sRGB byte interpolation and straight alpha rounding for all R8 values', () => {
  const p = patch();
  p.region = { x: 0, y: 0, width: 256, height: 1 };
  p.mask = Uint8Array.from({ length: 256 }, (_, i) => i);
  p.image.rgba = new Uint8Array([255, 0, 0, 127]);
  const original = data(256, 1, Array(256).fill([0, 0, 255, 63]).flat());
  const output = stagePlacement(original, p)!;
  for (let i = 0; i < 256; i++) {
    const weight = 127 * i + 63 * (255 - i);
    expect([...output.data.slice(4 * i, 4 * i + 4)]).toEqual([
      Math.round((255 * 127 * i) / weight),
      0,
      Math.round((255 * 63 * (255 - i)) / weight),
      Math.round(weight / 255),
    ]);
  }
});

it('budgets both the new raster backing and tile fanout before allocating a layer', async () => {
  const { placementFits } = await import('./batchPlan');
  const p = patch();
  p.newLayer = true;
  const doc = { width: 8192, height: 8192 };
  expect(placementFits(p, doc)).toBe(true);
  expect(placementFits(p, { width: 16384, height: 16384 })).toBe(false);
  p.region = { x: 255, y: 255, width: 4096, height: 1024 };
  p.mask = new Uint8Array(4096 * 1024);
  expect(placementFits(p, doc)).toBe(true);
  p.region = { x: 0, y: 0, width: 32769, height: 1 };
  p.mask = new Uint8Array(32769);
  expect(placementFits(p, { width: 32769, height: 4 })).toBe(false);
});
