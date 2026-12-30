import { describe, expect, it, vi } from 'vitest';
import { GpuLayerStore } from './GpuLayerStore';
import { TileResidencyManager } from './TileResidencyManager';
import { GpuLayerResidencyHelper } from './gpuCanvasRendererResidency';

vi.stubGlobal('GPUTextureUsage', {
  TEXTURE_BINDING: 1,
  RENDER_ATTACHMENT: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
});

interface FakeTileTexture extends GPUTexture {
  __destroyed: boolean;
  __lastUpload: Uint8Array | null;
}

function createFakeGpuDevice() {
  const pendingWorkCallbacks: Array<() => void> = [];
  const createdTextures: FakeTileTexture[] = [];
  const writeTexture = vi.fn(
    (dest: { texture: FakeTileTexture }, data: Uint8Array, _layout: unknown, _size: unknown) => {
      dest.texture.__lastUpload = new Uint8Array(data);
    }
  );

  const device = {
    createTexture: vi.fn(() => {
      const texture = {
        __destroyed: false,
        __lastUpload: null,
        createView: vi.fn(() => ({}) as GPUTextureView),
        destroy: vi.fn(() => {
          texture.__destroyed = true;
        }),
      } as unknown as FakeTileTexture;
      createdTextures.push(texture);
      return texture;
    }),
    queue: {
      writeTexture,
      copyExternalImageToTexture: vi.fn(),
      onSubmittedWorkDone: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            pendingWorkCallbacks.push(resolve);
          })
      ),
    },
  } as unknown as GPUDevice;

  const flushSubmittedWork = async () => {
    while (pendingWorkCallbacks.length > 0) {
      const cb = pendingWorkCallbacks.shift();
      cb?.();
    }
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  return { device, createdTextures, writeTexture, flushSubmittedWork };
}

function createFakeCpuCanvas(
  width: number,
  height: number,
  rgba: [number, number, number, number]
) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = rgba[0];
    pixels[i + 1] = rgba[1];
    pixels[i + 2] = rgba[2];
    pixels[i + 3] = rgba[3];
  }
  const canvas = {
    width,
    height,
    getContext: vi.fn(() => ({
      getImageData: vi.fn((sx: number, sy: number, sw: number, sh: number) => {
        const out = new Uint8ClampedArray(sw * sh * 4);
        for (let y = 0; y < sh; y += 1) {
          const srcOffset = ((sy + y) * width + sx) * 4;
          out.set(pixels.subarray(srcOffset, srcOffset + sw * 4), y * sw * 4);
        }
        return { data: out, width: sw, height: sh } as ImageData;
      }),
    })),
  } as unknown as HTMLCanvasElement;
  return canvas;
}

describe('GpuLayerStore residency accounting and safe eviction loop', () => {
  it('tracks exact VRAM bytes across multiple layers sharing identical tile coordinates', () => {
    const { device } = createFakeGpuDevice();
    const tileSize = 64;
    const bytesPerTile = tileSize * tileSize * 4;
    const residency = new TileResidencyManager(1024 * 1024);
    const store = new GpuLayerStore({
      device,
      tileSize,
      format: 'rgba8unorm',
      width: 128,
      height: 128,
      residency,
    });

    for (let layerIdx = 0; layerIdx < 4; layerIdx += 1) {
      const layerId = `layer-${layerIdx}`;
      for (let ty = 0; ty < 2; ty += 1) {
        for (let tx = 0; tx < 2; tx += 1) {
          store.getOrCreateTile(layerId, { x: tx, y: ty });
        }
      }
    }

    expect(residency.getEntryCount()).toBe(16);
    expect(residency.getUsedBytes()).toBe(16 * bytesPerTile);

    store.removeLayer('layer-0');
    expect(residency.getEntryCount()).toBe(12);
    expect(residency.getUsedBytes()).toBe(12 * bytesPerTile);
  });

  it('never evicts pinned dirty tiles under tight budget and defers evicted texture destruction', async () => {
    const { device, flushSubmittedWork } = createFakeGpuDevice();
    const tileSize = 64;
    const bytesPerTile = tileSize * tileSize * 4;
    // Budget fits exactly 2 tiles
    const residency = new TileResidencyManager(2 * bytesPerTile);
    const store = new GpuLayerStore({
      device,
      tileSize,
      format: 'rgba8unorm',
      width: 128,
      height: 128,
      residency,
    });

    const dirtyTile = store.getOrCreateTile('layer-a', { x: 0, y: 0 });
    store.setTilePinned('layer-a', { x: 0, y: 0 }, true);

    const cleanTile = store.getOrCreateTile('layer-b', { x: 0, y: 0 });
    // Creating a 3rd tile exceeds 2-tile budget: must evict cleanTile, NOT pinned dirtyTile
    store.getOrCreateTile('layer-c', { x: 0, y: 0 });

    expect(store.getTile('layer-a', { x: 0, y: 0 })).toBe(dirtyTile);
    expect(store.getTile('layer-b', { x: 0, y: 0 })).toBeNull();
    expect(store.isTileEvictedClean('layer-b', { x: 0, y: 0 })).toBe(true);
    expect(residency.getPinnedSkipCount()).toBeGreaterThanOrEqual(1);

    // Evicted texture must NOT be destroyed synchronously before GPU work completes
    const cleanTex = cleanTile.texture as unknown as FakeTileTexture;
    expect(cleanTex.__destroyed).toBe(false);
    await flushSubmittedWork();
    expect(cleanTex.__destroyed).toBe(true);

    // Unpinning allows budget enforcement to evict if still over budget
    store.getOrCreateTile('layer-d', { x: 0, y: 0 });
    expect(store.getTile('layer-a', { x: 0, y: 0 })).toBe(dirtyTile);
    store.setTilePinned('layer-a', { x: 0, y: 0 }, false);
    expect(store.isTilePinned('layer-a', { x: 0, y: 0 })).toBe(false);
  });

  it('demand-pages evicted clean tiles back from CPU canvas with zero pixel loss', () => {
    const { device, writeTexture } = createFakeGpuDevice();
    const tileSize = 64;
    const bytesPerTile = tileSize * tileSize * 4;
    const residency = new TileResidencyManager(2 * bytesPerTile);
    const store = new GpuLayerStore({
      device,
      tileSize,
      format: 'rgba8unorm',
      width: 128,
      height: 64,
      residency,
    });

    const layerACanvas = createFakeCpuCanvas(128, 64, [201, 77, 33, 255]);
    const helper = new GpuLayerResidencyHelper();
    helper.setLayerCanvasResolver((id) => (id === 'layer-a' ? layerACanvas : null));

    store.uploadLayerFromCanvas('layer-a', layerACanvas);
    // Force eviction of layer-a tiles by allocating tiles on layer-b
    store.getOrCreateTile('layer-b', { x: 0, y: 0 });
    store.getOrCreateTile('layer-b', { x: 1, y: 0 });

    expect(store.getTile('layer-a', { x: 0, y: 0 })).toBeNull();
    expect(store.isTileEvictedClean('layer-a', { x: 0, y: 0 })).toBe(true);

    const uploadsBeforeRestore = writeTexture.mock.calls.length;
    const restored = helper.ensureTileResident(store, 'layer-a', { x: 0, y: 0 });

    expect(restored).not.toBeNull();
    expect(store.isTileEvictedClean('layer-a', { x: 0, y: 0 })).toBe(false);
    expect(writeTexture.mock.calls.length).toBe(uploadsBeforeRestore + 1);

    const restoredTex = restored!.texture as unknown as FakeTileTexture;
    expect(restoredTex.__lastUpload).not.toBeNull();
    expect(Array.from(restoredTex.__lastUpload!.subarray(0, 4))).toEqual([201, 77, 33, 255]);
  });

  it('skips allocating GPU tile textures for fully transparent tiles and releases cleared tiles', async () => {
    const { device, flushSubmittedWork } = createFakeGpuDevice();
    const residency = new TileResidencyManager(1024 * 1024);
    const store = new GpuLayerStore({
      device,
      tileSize: 64,
      format: 'rgba8unorm',
      width: 128,
      height: 64,
      residency,
    });

    const blankCanvas = createFakeCpuCanvas(128, 64, [0, 0, 0, 0]);
    store.uploadLayerFromCanvas('blank-layer', blankCanvas);
    expect(store.listTiles('blank-layer')).toHaveLength(0);
    expect(residency.getUsedBytes()).toBe(0);

    const paintedCanvas = createFakeCpuCanvas(128, 64, [10, 20, 30, 255]);
    store.uploadLayerFromCanvas('blank-layer', paintedCanvas);
    expect(store.listTiles('blank-layer')).toHaveLength(2);
    const allocatedTextures = store
      .listTiles('blank-layer')
      .map((t) => t.texture as unknown as FakeTileTexture);

    store.uploadLayerFromCanvas('blank-layer', blankCanvas);
    expect(store.listTiles('blank-layer')).toHaveLength(0);
    expect(residency.getUsedBytes()).toBe(0);
    await flushSubmittedWork();
    expect(allocatedTextures.every((tex) => tex.__destroyed)).toBe(true);
  });
});
