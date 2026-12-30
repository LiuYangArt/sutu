import { describe, expect, it, vi } from 'vitest';
import {
  readbackTilesToLayer,
  type GpuCanvasRendererReadbackContext,
} from './gpuCanvasRendererReadback';
import { GpuReadbackStagingPool } from './gpuReadbackStagingPool';
import type { TileCoord, TileRect } from './GpuLayerStore';

vi.stubGlobal('GPUBufferUsage', { COPY_DST: 2, MAP_READ: 1 });
vi.stubGlobal('GPUMapMode', { READ: 1 });

const TILE_SIZE = 64;

function createBatchedReadbackFixture(tileCoords: TileCoord[]) {
  const createBuffer = vi.fn((desc: { size: number }) => {
    const backing = new Uint8Array(desc.size);
    let mapState: GPUBufferMapState = 'unmapped';
    return {
      get mapState() {
        return mapState;
      },
      mapAsync: vi.fn(async () => {
        mapState = 'mapped';
      }),
      getMappedRange: (offset = 0, size = backing.byteLength) =>
        backing.buffer.slice(offset, offset + size),
      unmap: vi.fn(() => {
        mapState = 'unmapped';
      }),
      destroy: vi.fn(),
      __backing: backing,
    } as unknown as GPUBuffer;
  });

  const createCommandEncoder = vi.fn(() => ({
    copyTextureToBuffer: vi.fn(),
    finish: vi.fn(() => ({}) as GPUCommandBuffer),
  }));
  const submit = vi.fn();
  const onSubmittedWorkDone = vi.fn(async () => undefined);
  const setTilePinned = vi.fn();

  const device = {
    createBuffer,
    createCommandEncoder,
    queue: { submit, onSubmittedWorkDone },
  } as unknown as GPUDevice;

  const stagingPool = new GpuReadbackStagingPool(device, 4);

  const ctx = {
    device,
    width: 512,
    height: 512,
    tileSize: TILE_SIZE,
    stagingPool,
    layerStore: {
      getTile: vi.fn((_layerId: string, coord: TileCoord) =>
        tileCoords.some((item) => item.x === coord.x && item.y === coord.y)
          ? {
              key: `${coord.x}_${coord.y}`,
              coord,
              texture: {} as GPUTexture,
              view: {} as GPUTextureView,
            }
          : null
      ),
      getTileRect: vi.fn(
        (coord: TileCoord): TileRect => ({
          originX: coord.x * TILE_SIZE,
          originY: coord.y * TILE_SIZE,
          width: TILE_SIZE,
          height: TILE_SIZE,
        })
      ),
      setTilePinned,
    },
  } as unknown as GpuCanvasRendererReadbackContext;

  const putImageData = vi.fn();
  const targetCtx = { putImageData } as unknown as CanvasRenderingContext2D;

  return {
    ctx,
    device,
    stagingPool,
    createBuffer,
    createCommandEncoder,
    submit,
    onSubmittedWorkDone,
    setTilePinned,
    putImageData,
    targetCtx,
  };
}

describe('readbackTilesToLayer pooled batched chunking and cooperative abort', () => {
  it('batches 4 tiles per single encoder+submit and reuses pooled staging buffers across chunks', async () => {
    const tiles: TileCoord[] = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 3, y: 0 },
      { x: 0, y: 1 },
      { x: 1, y: 1 },
    ];
    const fixture = createBatchedReadbackFixture(tiles);
    const written: TileCoord[] = [];

    await readbackTilesToLayer(fixture.ctx, {
      layerId: 'layer-1',
      tiles,
      targetCtx: fixture.targetCtx,
      chunkTileCount: 4,
      onTileWritten: (coord) => written.push(coord),
    });

    // 6 tiles with chunk size 4 -> 2 encoders / 2 queue submits (not 6!)
    expect(fixture.createCommandEncoder).toHaveBeenCalledTimes(2);
    expect(fixture.submit).toHaveBeenCalledTimes(2);
    // Staging pool allocates at most 4 buffers and reuses them for the 2nd chunk
    expect(fixture.createBuffer).toHaveBeenCalledTimes(4);
    expect(fixture.stagingPool.getPooledCount()).toBe(4);
    // No upfront redundant queue.onSubmittedWorkDone() stall
    expect(fixture.onSubmittedWorkDone).not.toHaveBeenCalled();
    expect(fixture.putImageData).toHaveBeenCalledTimes(6);
    expect(written).toHaveLength(6);
    expect(fixture.setTilePinned).toHaveBeenCalledTimes(6);
  });

  it('aborts before putImageData when a new stroke starts while mapAsync is in flight', async () => {
    const tiles: TileCoord[] = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ];
    const fixture = createBatchedReadbackFixture(tiles);
    let drawingStarted = false;
    const written: TileCoord[] = [];

    // Flip drawing flag right when mapAsync is invoked
    fixture.createBuffer.mockImplementation((desc: { size: number }) => {
      const backing = new Uint8Array(desc.size);
      let mapState: GPUBufferMapState = 'unmapped';
      return {
        get mapState() {
          return mapState;
        },
        mapAsync: vi.fn(async () => {
          drawingStarted = true;
          mapState = 'mapped';
        }),
        getMappedRange: () => backing.buffer,
        unmap: vi.fn(() => {
          mapState = 'unmapped';
        }),
        destroy: vi.fn(),
      } as unknown as GPUBuffer;
    });

    await readbackTilesToLayer(fixture.ctx, {
      layerId: 'layer-1',
      tiles,
      targetCtx: fixture.targetCtx,
      shouldAbort: () => drawingStarted,
      onTileWritten: (coord) => written.push(coord),
    });

    // Must yield without writing ImageData and without unpinning tiles
    expect(fixture.putImageData).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
    expect(fixture.setTilePinned).not.toHaveBeenCalled();
  });
});
