import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SelectionMaskGpu } from './SelectionMaskGpu';
import { buildSelectionGpuR8FromImageData } from '@/stores/selectionGpuMaskPayload';

const globalWithGpu = globalThis as unknown as {
  GPUTextureUsage?: Record<string, number>;
};
const originalGpuTextureUsage = globalWithGpu.GPUTextureUsage;

beforeAll(() => {
  if (typeof globalWithGpu.GPUTextureUsage === 'undefined') {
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
  if (originalGpuTextureUsage === undefined) {
    delete globalWithGpu.GPUTextureUsage;
  } else {
    globalWithGpu.GPUTextureUsage = originalGpuTextureUsage;
  }
});

interface FakeTexture {
  width: number;
  height: number;
  pixels: Uint8Array;
  destroy: ReturnType<typeof vi.fn>;
  createView: () => GPUTextureView;
}

function createFakeGpuDevice() {
  const textures: FakeTexture[] = [];
  let workDoneResolve: (() => void) | null = null;
  const writeCalls: Array<{
    origin: { x: number; y: number };
    size: { width: number; height: number };
    bytesPerRow: number;
    dataSnapshot: Uint8Array;
  }> = [];
  const submitCalls = vi.fn();
  const beginRenderPassSpy = vi.fn();

  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const size = Array.isArray(desc.size)
        ? { width: desc.size[0] ?? 1, height: desc.size[1] ?? 1 }
        : {
            width: (desc.size as GPUExtent3DDict).width,
            height: (desc.size as GPUExtent3DDict).height ?? 1,
          };
      const tex: FakeTexture = {
        width: size.width,
        height: size.height,
        pixels: new Uint8Array(size.width * size.height),
        destroy: vi.fn(),
        createView: vi.fn(
          () => ({ label: `view-${textures.length}` }) as unknown as GPUTextureView
        ),
      };
      textures.push(tex);
      return tex as unknown as GPUTexture;
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: beginRenderPassSpy,
      finish: vi.fn(() => ({ label: 'cmd' })),
    })),
    queue: {
      writeTexture: vi.fn(
        (
          dest: { texture: GPUTexture; origin?: { x?: number; y?: number } },
          data: Uint8Array,
          layout: { bytesPerRow: number },
          size: { width: number; height: number }
        ) => {
          const tex = dest.texture as unknown as FakeTexture;
          const ox = dest.origin?.x ?? 0;
          const oy = dest.origin?.y ?? 0;
          const snapshot = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
          writeCalls.push({
            origin: { x: ox, y: oy },
            size: { width: size.width, height: size.height },
            bytesPerRow: layout.bytesPerRow,
            dataSnapshot: snapshot,
          });
          for (let y = 0; y < size.height; y += 1) {
            const srcRow = y * layout.bytesPerRow;
            const dstRow = (oy + y) * tex.width + ox;
            for (let x = 0; x < size.width; x += 1) {
              tex.pixels[dstRow + x] = data[srcRow + x] ?? 0;
            }
          }
        }
      ),
      submit: submitCalls,
      onSubmittedWorkDone: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            workDoneResolve = resolve;
          })
      ),
    },
  };

  return {
    device: device as unknown as GPUDevice,
    textures,
    writeCalls,
    submitCalls,
    beginRenderPassSpy,
    flushWorkDone: async () => {
      const resolve = workDoneResolve;
      workDoneResolve = null;
      resolve?.();
      await new Promise<void>((r) => setTimeout(r, 0));
    },
  };
}

function createRectMask(
  width: number,
  height: number,
  rect: { left: number; top: number; right: number; bottom: number },
  alpha = 255
): ImageData {
  const mask = new ImageData(width, height);
  for (let y = rect.top; y < rect.bottom; y += 1) {
    for (let x = rect.left; x < rect.right; x += 1) {
      const idx = (y * width + x) * 4;
      mask.data[idx] = 255;
      mask.data[idx + 1] = 255;
      mask.data[idx + 2] = 255;
      mask.data[idx + 3] = alpha;
    }
  }
  return mask;
}

describe('SelectionMaskGpu', () => {
  it('reuses the texture across partial selections and clears stale regions without residuals or loadOp clear', () => {
    const fake = createFakeGpuDevice();
    const maskGpu = new SelectionMaskGpu(fake.device);

    const rectA = { left: 4, top: 4, right: 12, bottom: 12 };
    const maskA = createRectMask(32, 32, rectA, 200);
    const r8A = buildSelectionGpuR8FromImageData(maskA, { x: 4, y: 4, width: 8, height: 8 });
    maskGpu.update(maskA, rectA, r8A);

    expect(fake.textures).toHaveLength(1);
    expect(fake.submitCalls).toHaveBeenCalledTimes(1);
    expect(fake.beginRenderPassSpy).not.toHaveBeenCalled();

    // Disjoint second selection must reuse the same texture and clear rectA completely.
    const rectB = { left: 20, top: 18, right: 28, bottom: 26 };
    const maskB = createRectMask(32, 32, rectB, 180);
    const r8B = buildSelectionGpuR8FromImageData(maskB, { x: 20, y: 18, width: 8, height: 8 });
    maskGpu.update(maskB, rectB, r8B);

    expect(fake.textures).toHaveLength(1);
    expect(fake.beginRenderPassSpy).not.toHaveBeenCalled();
    const tex = fake.textures[0]!;
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const expected =
          x >= rectB.left && x < rectB.right && y >= rectB.top && y < rectB.bottom ? 180 : 0;
        expect(tex.pixels[y * 32 + x]).toBe(expected);
      }
    }
  });

  it('clears only the uncovered difference when switching to an overlapping selection', () => {
    const fake = createFakeGpuDevice();
    const maskGpu = new SelectionMaskGpu(fake.device);

    const rectA = { left: 2, top: 2, right: 10, bottom: 10 };
    const maskA = createRectMask(24, 24, rectA, 255);
    maskGpu.update(maskA, rectA);

    fake.writeCalls.length = 0;

    const rectB = { left: 6, top: 6, right: 14, bottom: 14 };
    const maskB = createRectMask(24, 24, rectB, 128);
    maskGpu.update(maskB, rectB);

    expect(fake.textures).toHaveLength(1);
    const tex = fake.textures[0]!;
    for (let y = 0; y < 24; y += 1) {
      for (let x = 0; x < 24; x += 1) {
        const expected =
          x >= rectB.left && x < rectB.right && y >= rectB.top && y < rectB.bottom ? 128 : 0;
        expect(tex.pixels[y * 24 + x]).toBe(expected);
      }
    }
  });

  it('produces identical GPU texture contents between gpuMaskR8 fast path and ImageData fallback', () => {
    const fakeR8 = createFakeGpuDevice();
    const fakeFallback = createFakeGpuDevice();
    const gpuR8 = new SelectionMaskGpu(fakeR8.device);
    const gpuFallback = new SelectionMaskGpu(fakeFallback.device);

    const mask = new ImageData(32, 24);
    for (let y = 5; y < 17; y += 1) {
      for (let x = 3; x < 27; x += 1) {
        const idx = (y * 32 + x) * 4;
        mask.data[idx] = 255;
        mask.data[idx + 1] = 255;
        mask.data[idx + 2] = 255;
        mask.data[idx + 3] = (x * 7 + y * 13) % 256;
      }
    }
    const bounds = { left: 3, top: 5, right: 27, bottom: 17 };
    const r8 = buildSelectionGpuR8FromImageData(mask, { x: 3, y: 5, width: 24, height: 12 });

    gpuR8.update(mask, bounds, r8);
    gpuFallback.update(mask, bounds, null);

    expect(Array.from(fakeR8.textures[0]!.pixels)).toEqual(
      Array.from(fakeFallback.textures[0]!.pixels)
    );
  });

  it('clears empty selection region and defers texture destruction on resize or null', async () => {
    const fake = createFakeGpuDevice();
    const maskGpu = new SelectionMaskGpu(fake.device);

    const rectA = { left: 4, top: 4, right: 10, bottom: 10 };
    const maskA = createRectMask(20, 20, rectA, 255);
    maskGpu.update(maskA, rectA);
    const firstTex = fake.textures[0]!;

    // Empty bounds on same-size mask zeroes out previous non-zero area without recreating texture.
    maskGpu.update(new ImageData(20, 20), { left: 0, top: 0, right: 0, bottom: 0 });
    expect(fake.textures).toHaveLength(1);
    expect(firstTex.pixels.every((v) => v === 0)).toBe(true);

    // Resizing defers destruction of the old texture until onSubmittedWorkDone settles.
    const resizedMask = createRectMask(24, 24, { left: 1, top: 1, right: 4, bottom: 4 }, 255);
    maskGpu.update(resizedMask, { left: 1, top: 1, right: 4, bottom: 4 });
    expect(fake.textures).toHaveLength(2);
    expect(firstTex.destroy).not.toHaveBeenCalled();

    await fake.flushWorkDone();
    expect(firstTex.destroy).toHaveBeenCalledTimes(1);

    // Setting null clears view and defers destruction of the second texture.
    const secondTex = fake.textures[1]!;
    maskGpu.update(null);
    expect(maskGpu.getTextureView()).toBeNull();
    expect(secondTex.destroy).not.toHaveBeenCalled();

    await fake.flushWorkDone();
    expect(secondTex.destroy).toHaveBeenCalledTimes(1);
  });
});
