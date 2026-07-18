import { describe, expect, it, vi } from 'vitest';
import {
  readbackLayerExport,
  type GpuCanvasRendererReadbackContext,
} from './gpuCanvasRendererReadback';
import type { TileCoord, TileRect } from './GpuLayerStore';

// jsdom has no WebGPU globals; stub the constants the readback path uses.
vi.stubGlobal('GPUBufferUsage', { COPY_DST: 2, MAP_READ: 1 });
vi.stubGlobal('GPUMapMode', { READ: 1 });

const TILE_SIZE = 128;

type FakeTexture = GPUTexture & { __pixels: Uint8ClampedArray };
type FakeBuffer = GPUBuffer & { __backing: Uint8Array };

interface AllocatedTile {
  coord: TileCoord;
  texture: FakeTexture;
}

function makeTilePixels(coord: TileCoord, marker: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = marker;
    pixels[i + 1] = coord.x;
    pixels[i + 2] = coord.y;
    pixels[i + 3] = 255;
  }
  return pixels;
}

function makeTexture(pixels: Uint8ClampedArray): FakeTexture {
  return { __pixels: pixels } as unknown as FakeTexture;
}

function createFakeContext(args: { width: number; height: number; allocated: AllocatedTile[] }): {
  ctx: GpuCanvasRendererReadbackContext;
  createBuffer: (desc: { size: number }) => FakeBuffer;
} {
  const { width, height, allocated } = args;
  const createBuffer = vi.fn((desc: { size: number }): FakeBuffer => {
    const backing = new Uint8Array(desc.size);
    let mapState: GPUBufferMapState = 'unmapped';
    const buffer = {
      get mapState() {
        return mapState;
      },
      mapAsync: vi.fn(async () => {
        mapState = 'mapped';
      }),
      getMappedRange: () => backing.buffer,
      unmap: vi.fn(() => {
        mapState = 'unmapped';
      }),
      destroy: vi.fn(),
      __backing: backing,
    } as unknown as FakeBuffer;
    return buffer;
  });

  const device = {
    createBuffer,
    createCommandEncoder: vi.fn(() => ({
      copyTextureToBuffer: vi.fn(
        (
          source: { texture: FakeTexture },
          destination: { buffer: FakeBuffer; bytesPerRow: number },
          size: [number, number]
        ) => {
          const [copyWidth, copyHeight] = size;
          const { bytesPerRow } = destination;
          for (let y = 0; y < copyHeight; y += 1) {
            const srcRow = source.texture.__pixels.subarray(
              y * copyWidth * 4,
              (y + 1) * copyWidth * 4
            );
            destination.buffer.__backing.set(srcRow, y * bytesPerRow);
          }
        }
      ),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  };

  const layerStore = {
    listTiles: vi.fn((layerId: string) =>
      layerId === 'layer_a'
        ? allocated.map((tile) => ({
            key: `${tile.coord.x}:${tile.coord.y}`,
            coord: tile.coord,
            texture: tile.texture,
            view: {} as GPUTextureView,
          }))
        : []
    ),
    getTileRect: vi.fn((coord: TileCoord): TileRect => {
      const originX = coord.x * TILE_SIZE;
      const originY = coord.y * TILE_SIZE;
      return {
        originX,
        originY,
        width: Math.min(TILE_SIZE, Math.max(0, width - originX)),
        height: Math.min(TILE_SIZE, Math.max(0, height - originY)),
      };
    }),
    getTile: vi.fn((layerId: string, coord: TileCoord) =>
      layerId === 'layer_a'
        ? (allocated.find((tile) => tile.coord.x === coord.x && tile.coord.y === coord.y) ?? null)
        : null
    ),
  };

  const ctx = {
    device,
    width,
    height,
    tileSize: TILE_SIZE,
    layerStore,
  } as unknown as GpuCanvasRendererReadbackContext;
  return { ctx, createBuffer };
}

function tileAt(coord: TileCoord, marker: number): AllocatedTile {
  return { coord, texture: makeTexture(makeTilePixels(coord, marker)) };
}

describe('readbackLayerExport sparse tile readback', () => {
  it('only maps readback buffers for tiles allocated to the layer', async () => {
    const allocated = [tileAt({ x: 0, y: 0 }, 7), tileAt({ x: 2, y: 1 }, 9)];
    const { ctx, createBuffer } = createFakeContext({ width: 300, height: 200, allocated });

    const image = await readbackLayerExport(ctx, { layerId: 'layer_a', chunkSize: 2048 });

    // Exactly one buffer per allocated tile; the (1,0) and (0,1) grid tiles
    // are never mapped from the GPU.
    expect(createBuffer).toHaveBeenCalledTimes(allocated.length);
    expect(image.width).toBe(300);
    expect(image.height).toBe(200);
  });

  it('keeps unallocated regions strictly transparent', async () => {
    const allocated = [tileAt({ x: 1, y: 1 }, 42)];
    const { ctx } = createFakeContext({ width: 300, height: 200, allocated });

    const image = await readbackLayerExport(ctx, { layerId: 'layer_a' });

    const alphaAt = (x: number, y: number) => image.data[(y * image.width + x) * 4 + 3];
    // Inside the allocated tile at grid (1,1) -> pixels [128,256) x [128,200).
    expect(alphaAt(130, 130)).toBe(255);
    expect(image.data[(130 * image.width + 130) * 4]).toBe(42);
    // Outside any allocated tile stays transparent.
    expect(alphaAt(10, 10)).toBe(0);
    expect(alphaAt(290, 60)).toBe(0);
  });

  it('matches manual full-grid composition byte-for-byte, including edge tiles', async () => {
    const allocated = [
      tileAt({ x: 0, y: 0 }, 3),
      tileAt({ x: 2, y: 1 }, 4), // edge tile: 44x72 in a 300x200 doc
      tileAt({ x: 1, y: 1 }, 5),
    ];
    const width = 300;
    const height = 200;
    const { ctx } = createFakeContext({ width, height, allocated });

    const image = await readbackLayerExport(ctx, { layerId: 'layer_a' });

    // Reference composition: place each allocated tile at its grid position.
    const expected = new Uint8ClampedArray(width * height * 4);
    for (const tile of allocated) {
      const originX = tile.coord.x * TILE_SIZE;
      const originY = tile.coord.y * TILE_SIZE;
      const tileWidth = Math.min(TILE_SIZE, width - originX);
      const tileHeight = Math.min(TILE_SIZE, height - originY);
      for (let y = 0; y < tileHeight; y += 1) {
        const srcStart = y * TILE_SIZE * 4;
        const srcEnd = srcStart + tileWidth * 4;
        const dstStart = ((originY + y) * width + originX) * 4;
        expected.set(tile.texture.__pixels.subarray(srcStart, srcEnd), dstStart);
      }
    }
    expect(image.data).toEqual(expected);
  });

  it('returns a fully transparent ImageData for an empty layer without any GPU map', async () => {
    const { ctx, createBuffer } = createFakeContext({ width: 64, height: 64, allocated: [] });

    const image = await readbackLayerExport(ctx, { layerId: 'ghost', chunkSize: 2048 });

    expect(createBuffer).not.toHaveBeenCalled();
    expect(image.data.every((value) => value === 0)).toBe(true);
  });

  it('writes the composed image into the optional target context', async () => {
    const allocated = [tileAt({ x: 0, y: 0 }, 8)];
    const { ctx } = createFakeContext({ width: 128, height: 128, allocated });
    const putImageData = vi.fn();
    const targetCtx = { putImageData } as unknown as CanvasRenderingContext2D;

    const image = await readbackLayerExport(ctx, { layerId: 'layer_a', targetCtx });

    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledWith(image, 0, 0);
  });
});
