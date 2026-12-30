import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SPARSE_SCRATCH_BYTES_PER_TILE,
  SPARSE_SCRATCH_TILE_SIZE,
  SparseScratchPlane,
  SparseScratchTilePool,
  resolveSparseTileCoordForDocTile,
} from './SparseScratchPool';

const globalWithGpu = globalThis as unknown as {
  GPUTextureUsage?: Record<string, number>;
};
const originalUsage = globalWithGpu.GPUTextureUsage;

beforeAll(() => {
  if (!globalWithGpu.GPUTextureUsage) {
    globalWithGpu.GPUTextureUsage = {
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    };
  }
});

afterAll(() => {
  if (originalUsage === undefined) delete globalWithGpu.GPUTextureUsage;
  else globalWithGpu.GPUTextureUsage = originalUsage;
});

function createFakeDevice(maxTextureDimension2D = 8192) {
  let workDoneResolvers: Array<() => void> = [];
  const createdTextures: Array<{
    label: string;
    width: number;
    height: number;
    destroy: ReturnType<typeof vi.fn>;
  }> = [];
  const clearPasses: Array<{ view: unknown; loadOp: GPULoadOp; storeOp: GPUStoreOp }> = [];
  let submitCount = 0;

  const device = {
    limits: { maxTextureDimension2D },
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const [width, height] = Array.isArray(desc.size)
        ? [desc.size[0] ?? 1, desc.size[1] ?? 1]
        : [(desc.size as GPUExtent3DDict).width, (desc.size as GPUExtent3DDict).height ?? 1];
      if (width > maxTextureDimension2D || height > maxTextureDimension2D) {
        throw new Error(`Texture ${width}x${height} exceeds limit ${maxTextureDimension2D}`);
      }
      const destroy = vi.fn();
      const entry = { label: desc.label ?? 'tex', width, height, destroy };
      createdTextures.push(entry);
      const view = { __label: `view:${entry.label}` } as unknown as GPUTextureView;
      return {
        label: entry.label,
        width,
        height,
        createView: vi.fn(() => view),
        destroy,
      } as unknown as GPUTexture;
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn((desc: GPURenderPassDescriptor) => {
        const att = Array.from(desc.colorAttachments)[0]!;
        clearPasses.push({ view: att.view, loadOp: att.loadOp, storeOp: att.storeOp });
        return { end: vi.fn() };
      }),
      finish: vi.fn(() => ({}) as GPUCommandBuffer),
    })),
    queue: {
      writeTexture: vi.fn(),
      submit: vi.fn(() => {
        submitCount += 1;
      }),
      onSubmittedWorkDone: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            workDoneResolvers.push(resolve);
          })
      ),
    },
  } as unknown as GPUDevice;

  const flushWorkDone = async () => {
    const resolvers = workDoneResolvers;
    workDoneResolvers = [];
    for (const r of resolvers) r();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return {
    device,
    createdTextures,
    clearPasses,
    getSubmitCount: () => submitCount,
    flushWorkDone,
  };
}

describe('SparseScratchTilePool & SparseScratchPlane', () => {
  it('starts with zero pooled tiles (only 1x 512x512 shared work tile) and never exceeds 512px', () => {
    const env = createFakeDevice(8192);
    const pool = new SparseScratchTilePool(env.device);
    const primary = new SparseScratchPlane(pool, 16000, 16000);
    const dualMask = new SparseScratchPlane(pool, 16000, 16000);
    const dualBlend = new SparseScratchPlane(pool, 16000, 16000);
    const display = new SparseScratchPlane(pool, 16000, 16000);

    const stats = pool.getStats();
    expect(stats.activeTileCount).toBe(0);
    expect(stats.idleTileCount).toBe(0);
    expect(stats.sharedWorkTileBytes).toBe(SPARSE_SCRATCH_BYTES_PER_TILE);
    expect(stats.allocatedBytes).toBe(SPARSE_SCRATCH_BYTES_PER_TILE);
    expect(stats.maxTextureDimensionCreated).toBe(SPARSE_SCRATCH_TILE_SIZE);
    expect(primary.getTileCount()).toBe(0);
    expect(dualMask.getTileCount()).toBe(0);
    expect(dualBlend.getTileCount()).toBe(0);
    expect(display.getTileCount()).toBe(0);

    // Every created texture fits within 512x512 (1 sharedWorkTile + 1 zeroReadTile 1x1)
    expect(env.createdTextures).toHaveLength(2);
    for (const tex of env.createdTextures) {
      expect(tex.width).toBeLessThanOrEqual(512);
      expect(tex.height).toBeLessThanOrEqual(512);
    }

    pool.destroy();
  });

  it('allocates tiles lazily with full-tile hardware fast-clear, recycles in O(1), and defers eviction destroy', async () => {
    const env = createFakeDevice(8192);
    const pool = new SparseScratchTilePool(env.device, { maxIdleTiles: 2 });
    const plane = new SparseScratchPlane(pool, 16000, 16000);

    // First touch of 4 tiles across a 16000x16000 canvas (including beyond 8192!)
    const enc = env.device.createCommandEncoder();
    const t0 = plane.getOrAllocateTile(0, 0, enc);
    const t1 = plane.getOrAllocateTile(16, 16, enc); // origin (8192, 8192)
    const t2 = plane.getOrAllocateTile(29, 29, enc); // origin (14848, 14848)
    const t3 = plane.getOrAllocateTile(31, 31, enc); // origin (15872, 15872)

    // Repeat touch returns the exact same tile & stable GPUTextureView without extra clear
    expect(plane.getOrAllocateTile(16, 16, enc)).toBe(t1);
    expect(plane.getTile(16, 16)?.view).toBe(t1.view);
    expect(env.clearPasses).toHaveLength(4);
    for (const pass of env.clearPasses) {
      expect(pass.loadOp).toBe('clear');
      expect(pass.storeOp).toBe('store');
    }

    expect(pool.getStats().activeTileCount).toBe(4);
    expect(pool.getStats().idleTileCount).toBe(0);
    expect(pool.getStats().allocatedBytes).toBe(5 * SPARSE_SCRATCH_BYTES_PER_TILE); // 4 active + 1 work

    // O(1) releaseAll: zero GPU submit/clear passes, keeps maxIdleTiles=2 warm, defers destroy of 2 evicted
    const submitsBeforeRelease = env.getSubmitCount();
    plane.releaseAll();
    expect(env.getSubmitCount()).toBe(submitsBeforeRelease);
    expect(plane.getTileCount()).toBe(0);
    expect(pool.getStats().activeTileCount).toBe(0);
    expect(pool.getStats().idleTileCount).toBe(2);
    expect(pool.getStats().totalEvictions).toBe(2);

    // Evicted tiles MUST NOT be destroyed synchronously before GPU work finishes
    const destroyedBeforeFlush = [t0, t1, t2, t3].filter(
      (tile) => (tile.texture.destroy as ReturnType<typeof vi.fn>).mock.calls.length > 0
    );
    expect(destroyedBeforeFlush).toHaveLength(0);

    await env.flushWorkDone();
    const destroyedAfterFlush = [t0, t1, t2, t3].filter(
      (tile) => (tile.texture.destroy as ReturnType<typeof vi.fn>).mock.calls.length > 0
    );
    expect(destroyedAfterFlush).toHaveLength(2);

    // Next stroke reuses warm idle tiles without calling device.createTexture
    const createdBeforeReuse = env.createdTextures.length;
    plane.getOrAllocateTile(5, 5, enc);
    plane.getOrAllocateTile(6, 5, enc);
    expect(env.createdTextures.length).toBe(createdBeforeReuse);
    expect(pool.getStats().totalRecycles).toBe(2);
  });

  it('maps every 512x512 document tile cleanly inside a single 512x512 scratch tile for scale 1.0, 0.5, and 0.25', () => {
    for (const scale of [1.0, 0.5, 0.25]) {
      for (let cy = 0; cy < 32; cy += 1) {
        for (let cx = 0; cx < 32; cx += 1) {
          const docOriginX = cx * 512;
          const docOriginY = cy * 512;
          const mapped = resolveSparseTileCoordForDocTile(docOriginX, docOriginY, scale);

          const startTexX = Math.floor(docOriginX * scale);
          const endTexX = Math.floor((docOriginX + 511) * scale);
          const startTexY = Math.floor(docOriginY * scale);
          const endTexY = Math.floor((docOriginY + 511) * scale);

          // Both top-left and bottom-right texels of the doc tile must lie inside [origin, origin+512)
          expect(startTexX).toBeGreaterThanOrEqual(mapped.originX);
          expect(endTexX).toBeLessThan(mapped.originX + 512);
          expect(startTexY).toBeGreaterThanOrEqual(mapped.originY);
          expect(endTexY).toBeLessThan(mapped.originY + 512);
        }
      }
    }
  });

  it('clamps edge doc tiles cleanly at 0.25x when canvas width is not a multiple of 4 (e.g. 2049px)', () => {
    const env = createFakeDevice(8192);
    const pool = new SparseScratchTilePool(env.device);
    // 2049 * 0.25 = floor(512.25) = 512 texels -> all texels [0..511] live in sx=0
    const plane = new SparseScratchPlane(pool, 512, 512);
    const enc = env.device.createCommandEncoder();
    const tile00 = plane.getOrAllocateTile(0, 0, enc);

    const edgeRef = plane.getTileForDocTile(2048, 0, 0.25);
    expect(edgeRef).not.toBeNull();
    expect(edgeRef?.texture).toBe(tile00.texture);
    expect(edgeRef?.originX).toBe(0);
    expect(edgeRef?.originY).toBe(0);

    pool.destroy();
  });
});
