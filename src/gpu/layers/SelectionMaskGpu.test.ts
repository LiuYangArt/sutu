import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SELECTION_MASK_MODE_BOUNDED,
  SELECTION_MASK_MODE_EMPTY,
  SELECTION_MASK_MODE_NONE,
  SelectionMaskGpu,
  type SelectionMaskBindingInfo,
} from './SelectionMaskGpu';
import { buildSelectionGpuR8FromImageData } from '@/stores/selectionGpuMaskPayload';
import {
  buildSelectionGpuR8FromCompactMask,
  createCompactSelectionMask,
  createFullCanvasCompactSelectionMask,
  createLazySelectionImageData,
  hasMaterializedSelectionImageData,
} from '@/stores/compactSelectionMask';
import tileCompositeWgsl from '../shaders/tileComposite.wgsl?raw';
import tileCurvesWgsl from '../shaders/tileCurvesComposite.wgsl?raw';
import tileGradientWgsl from '../shaders/tileGradientComposite.wgsl?raw';
import tileSelectionFillWgsl from '../shaders/tileSelectionFillComposite.wgsl?raw';
import tileTransformWgsl from '../shaders/tileTransformComposite.wgsl?raw';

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

function createFakeGpuDevice(maxTextureDimension2D = 8192) {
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
    limits: {
      maxTextureDimension2D,
    },
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const size = Array.isArray(desc.size)
        ? { width: desc.size[0] ?? 1, height: desc.size[1] ?? 1 }
        : {
            width: (desc.size as GPUExtent3DDict).width,
            height: (desc.size as GPUExtent3DDict).height ?? 1,
          };
      if (size.width > maxTextureDimension2D || size.height > maxTextureDimension2D) {
        throw new Error(
          `Texture dimension ${size.width}x${size.height} exceeds maxTextureDimension2D=${maxTextureDimension2D}`
        );
      }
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

/**
 * Exact CPU reference mirroring the WGSL `sample_selection_mask` implementation
 * across all 5 consuming shaders.
 */
function sampleSelectionLikeShader(
  binding: SelectionMaskBindingInfo,
  tex: FakeTexture | null,
  globalX: number,
  globalY: number
): number {
  if (binding.mode === SELECTION_MASK_MODE_NONE) return 1.0;
  if (binding.mode === SELECTION_MASK_MODE_EMPTY || !tex) return 0.0;
  const packedW = binding.extentPacked & 0xffff;
  const packedH = (binding.extentPacked >>> 16) & 0xffff;
  const selW = packedW !== 0 ? packedW : tex.width;
  const selH = packedH !== 0 ? packedH : tex.height;
  if (
    globalX < binding.originX ||
    globalY < binding.originY ||
    globalX >= binding.originX + selW ||
    globalY >= binding.originY + selH
  ) {
    return 0.0;
  }
  const localX = globalX - binding.originX;
  const localY = globalY - binding.originY;
  const texX =
    selW === tex.width
      ? Math.min(localX, tex.width - 1)
      : Math.min(Math.floor((localX * tex.width) / selW), tex.width - 1);
  const texY =
    selH === tex.height
      ? Math.min(localY, tex.height - 1)
      : Math.min(Math.floor((localY * tex.height) / selH), tex.height - 1);
  return (tex.pixels[texY * tex.width + texX] ?? 0) / 255;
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

describe('SelectionMaskGpu (bounded local texture)', () => {
  it('allocates only a 1000x1000 (~1 MB) texture on a 16000x16000 document with maxTextureDimension2D=8192', () => {
    const fake = createFakeGpuDevice(8192);
    const maskGpu = new SelectionMaskGpu(fake.device);

    const bounds = { x: 11200, y: 12400, width: 1000, height: 1000 };
    const alpha = new Uint8Array(bounds.width * bounds.height);
    alpha.fill(200);
    alpha[0] = 255;
    alpha[999 * 1000 + 999] = 128;
    const compact = createCompactSelectionMask(16000, 16000, bounds, alpha);
    const lazyMask = createLazySelectionImageData(compact);
    const gpuR8 = buildSelectionGpuR8FromCompactMask(compact);

    maskGpu.update(
      lazyMask,
      {
        left: bounds.x,
        top: bounds.y,
        right: bounds.x + bounds.width,
        bottom: bounds.y + bounds.height,
      },
      gpuR8
    );

    // Lazy ImageData must never materialize a 1.02 GB 16000x16000 RGBA array.
    expect(hasMaterializedSelectionImageData(lazyMask)).toBe(false);
    expect(fake.textures).toHaveLength(1);
    const tex = fake.textures[0]!;
    expect(tex.width).toBe(1000);
    expect(tex.height).toBe(1000);
    expect(tex.pixels.byteLength).toBe(1_000_000);

    const binding = maskGpu.getMaskBindingInfo();
    expect(binding.mode).toBe(SELECTION_MASK_MODE_BOUNDED);
    expect(binding.originX).toBe(11200);
    expect(binding.originY).toBe(12400);
    expect(binding.width).toBe(1000);
    expect(binding.height).toBe(1000);
    expect(binding.extentPacked).toBe(0);

    // Pixels outside bounds evaluate strictly to 0.0; inside evaluate accurately.
    expect(sampleSelectionLikeShader(binding, tex, 0, 0)).toBe(0.0);
    expect(sampleSelectionLikeShader(binding, tex, 11199, 12400)).toBe(0.0);
    expect(sampleSelectionLikeShader(binding, tex, 12200, 12400)).toBe(0.0);
    expect(sampleSelectionLikeShader(binding, tex, 11200, 12400)).toBeCloseTo(1.0, 4);
    expect(sampleSelectionLikeShader(binding, tex, 11500, 12800)).toBeCloseTo(200 / 255, 4);
    expect(sampleSelectionLikeShader(binding, tex, 12199, 13399)).toBeCloseTo(128 / 255, 4);
  });

  it('reuses bounded texture when switching between same-size selections at different origins', () => {
    const fake = createFakeGpuDevice();
    const maskGpu = new SelectionMaskGpu(fake.device);

    const rectA = { left: 4, top: 4, right: 12, bottom: 12 };
    const maskA = createRectMask(32, 32, rectA, 200);
    const r8A = buildSelectionGpuR8FromImageData(maskA, { x: 4, y: 4, width: 8, height: 8 });
    maskGpu.update(maskA, rectA, r8A);

    expect(fake.textures).toHaveLength(1);
    expect(fake.textures[0]!.width).toBe(8);
    expect(fake.textures[0]!.height).toBe(8);
    expect(fake.submitCalls).toHaveBeenCalledTimes(1);
    expect(fake.beginRenderPassSpy).not.toHaveBeenCalled();

    // Same 8x8 dimensions at a different origin reuses texture directly with zero residuals.
    const rectB = { left: 20, top: 18, right: 28, bottom: 26 };
    const maskB = createRectMask(32, 32, rectB, 180);
    const r8B = buildSelectionGpuR8FromImageData(maskB, { x: 20, y: 18, width: 8, height: 8 });
    maskGpu.update(maskB, rectB, r8B);

    expect(fake.textures).toHaveLength(1);
    const tex = fake.textures[0]!;
    const binding = maskGpu.getMaskBindingInfo();
    expect(binding.originX).toBe(20);
    expect(binding.originY).toBe(18);
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const expected =
          x >= rectB.left && x < rectB.right && y >= rectB.top && y < rectB.bottom ? 180 / 255 : 0;
        expect(sampleSelectionLikeShader(binding, tex, x, y)).toBeCloseTo(expected, 5);
      }
    }
  });

  it('uses mode=0 (1x1 whiteMaskView fast path, 0 textures) for null and full-canvas Select All', () => {
    const fake = createFakeGpuDevice(8192);
    const maskGpu = new SelectionMaskGpu(fake.device);

    const fullCompact = createFullCanvasCompactSelectionMask(16000, 16000);
    const fullLazy = createLazySelectionImageData(fullCompact);
    maskGpu.update(fullLazy, { left: 0, top: 0, right: 16000, bottom: 16000 }, null);

    expect(hasMaterializedSelectionImageData(fullLazy)).toBe(false);
    expect(fake.textures).toHaveLength(0);
    expect(maskGpu.getTextureView()).toBeNull();
    expect(maskGpu.hasActiveMask()).toBe(false);
    const binding = maskGpu.getMaskBindingInfo();
    expect(binding.mode).toBe(SELECTION_MASK_MODE_NONE);
    expect(sampleSelectionLikeShader(binding, null, 15999, 15999)).toBe(1.0);

    maskGpu.update(null);
    expect(maskGpu.getMaskBindingInfo().mode).toBe(SELECTION_MASK_MODE_NONE);
  });

  it('uses mode=2 (0 textures, shader returns 0.0) for empty active selections and defers destruction', async () => {
    const fake = createFakeGpuDevice();
    const maskGpu = new SelectionMaskGpu(fake.device);

    const rectA = { left: 4, top: 4, right: 10, bottom: 10 };
    const maskA = createRectMask(20, 20, rectA, 255);
    maskGpu.update(maskA, rectA);
    const firstTex = fake.textures[0]!;
    expect(firstTex.width).toBe(6);
    expect(firstTex.height).toBe(6);

    // Empty bounds on an active selection releases texture lazily and switches to mode=2.
    maskGpu.update(new ImageData(20, 20), { left: 0, top: 0, right: 0, bottom: 0 });
    expect(firstTex.destroy).not.toHaveBeenCalled();
    expect(maskGpu.getTextureView()).toBeNull();
    expect(maskGpu.hasActiveMask()).toBe(true);
    const emptyBinding = maskGpu.getMaskBindingInfo();
    expect(emptyBinding.mode).toBe(SELECTION_MASK_MODE_EMPTY);
    expect(sampleSelectionLikeShader(emptyBinding, null, 5, 5)).toBe(0.0);

    await fake.flushWorkDone();
    expect(firstTex.destroy).toHaveBeenCalledTimes(1);

    // Different-size selection allocates new bounded texture and defers destruction on null.
    const rectB = { left: 1, top: 1, right: 5, bottom: 4 };
    const maskB = createRectMask(24, 24, rectB, 255);
    maskGpu.update(maskB, rectB);
    expect(fake.textures).toHaveLength(2);
    const secondTex = fake.textures[1]!;
    expect(secondTex.width).toBe(4);
    expect(secondTex.height).toBe(3);

    maskGpu.update(null);
    expect(secondTex.destroy).not.toHaveBeenCalled();
    await fake.flushWorkDone();
    expect(secondTex.destroy).toHaveBeenCalledTimes(1);
  });

  it('safely downsamples oversized selection bounds exceeding maxTextureDimension2D', () => {
    const fake = createFakeGpuDevice(64);
    const maskGpu = new SelectionMaskGpu(fake.device);

    const bounds = { x: 10, y: 20, width: 128, height: 128 };
    const alpha = new Uint8Array(128 * 128);
    // Left half selected (255), right half unselected (0)
    for (let y = 0; y < 128; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        alpha[y * 128 + x] = 255;
      }
    }
    const compact = createCompactSelectionMask(256, 256, bounds, alpha);
    const lazyMask = createLazySelectionImageData(compact);
    maskGpu.update(lazyMask, { left: 10, top: 20, right: 138, bottom: 148 });

    expect(fake.textures).toHaveLength(1);
    const tex = fake.textures[0]!;
    expect(tex.width).toBe(64);
    expect(tex.height).toBe(64);

    const binding = maskGpu.getMaskBindingInfo();
    expect(binding.mode).toBe(SELECTION_MASK_MODE_BOUNDED);
    expect(binding.extentPacked).not.toBe(0);
    expect(sampleSelectionLikeShader(binding, tex, 9, 20)).toBe(0.0);
    expect(sampleSelectionLikeShader(binding, tex, 20, 40)).toBe(1.0);
    expect(sampleSelectionLikeShader(binding, tex, 120, 40)).toBe(0.0);
    expect(sampleSelectionLikeShader(binding, tex, 138, 40)).toBe(0.0);
  });

  it('produces identical bounded GPU texture contents across gpuMaskR8, compact, and ImageData paths', () => {
    const fakeR8 = createFakeGpuDevice();
    const fakeCompact = createFakeGpuDevice();
    const fakeFallback = createFakeGpuDevice();
    const gpuR8 = new SelectionMaskGpu(fakeR8.device);
    const gpuCompact = new SelectionMaskGpu(fakeCompact.device);
    const gpuFallback = new SelectionMaskGpu(fakeFallback.device);

    const mask = new ImageData(32, 24);
    const compactAlpha = new Uint8Array(24 * 12);
    for (let y = 5; y < 17; y += 1) {
      for (let x = 3; x < 27; x += 1) {
        const val = (x * 7 + y * 13) % 256;
        const idx = (y * 32 + x) * 4;
        mask.data[idx] = 255;
        mask.data[idx + 1] = 255;
        mask.data[idx + 2] = 255;
        mask.data[idx + 3] = val;
        compactAlpha[(y - 5) * 24 + (x - 3)] = val;
      }
    }
    const bounds = { left: 3, top: 5, right: 27, bottom: 17 };
    const r8 = buildSelectionGpuR8FromImageData(mask, { x: 3, y: 5, width: 24, height: 12 });
    const lazyMask = createLazySelectionImageData(
      createCompactSelectionMask(32, 24, { x: 3, y: 5, width: 24, height: 12 }, compactAlpha)
    );

    gpuR8.update(mask, bounds, r8);
    gpuCompact.update(lazyMask, bounds, null);
    gpuFallback.update(mask, bounds, null);

    expect(fakeR8.textures[0]!.width).toBe(24);
    expect(fakeR8.textures[0]!.height).toBe(12);
    expect(Array.from(fakeR8.textures[0]!.pixels)).toEqual(
      Array.from(fakeFallback.textures[0]!.pixels)
    );
    expect(Array.from(fakeCompact.textures[0]!.pixels)).toEqual(
      Array.from(fakeFallback.textures[0]!.pixels)
    );
    expect(hasMaterializedSelectionImageData(lazyMask)).toBe(false);
  });

  it('keeps all 5 consuming WGSL shaders aligned on bounded selection uniforms and mode fast paths', () => {
    const shaders = [
      { name: 'tileComposite', src: tileCompositeWgsl },
      { name: 'tileCurvesComposite', src: tileCurvesWgsl },
      { name: 'tileGradientComposite', src: tileGradientWgsl },
      { name: 'tileSelectionFillComposite', src: tileSelectionFillWgsl },
      { name: 'tileTransformComposite', src: tileTransformWgsl },
    ];
    for (const { src } of shaders) {
      expect(src).toContain('selection_origin: vec2<u32>,');
      expect(src).toContain('selection_mode: u32,');
      expect(src).toContain('selection_extent_packed: u32,');
      expect(src).toContain('if (uniforms.selection_mode == 0u)');
      expect(src).toContain('if (uniforms.selection_mode == 2u)');
    }
  });
});
