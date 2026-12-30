import { describe, expect, it, vi } from 'vitest';
import {
  computeMipLevelCount,
  computePolyphase1DWeights,
  generateTextureMipmaps,
} from './brushMipmapGenerator';
import { computeTextureMipLod } from '../pipeline/textureDabPacker';

vi.stubGlobal('GPUShaderStage', { FRAGMENT: 2 });
vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64, COPY_DST: 8 });

function downsample1DPolyphaseReference(src: Float32Array): Float32Array {
  const srcN = src.length;
  const dstN = Math.max(1, Math.floor(srcN / 2));
  const dst = new Float32Array(dstN);
  const isOdd = srcN > 1 && (srcN & 1) === 1;
  for (let i = 0; i < dstN; i += 1) {
    const [w0, w1, w2] = computePolyphase1DWeights(srcN, i);
    const s0 = src[Math.min(srcN - 1, i * 2)] ?? 0;
    const s1 = src[Math.min(srcN - 1, i * 2 + 1)] ?? 0;
    const s2 = src[Math.min(srcN - 1, i * 2 + 2)] ?? 0;
    dst[i] = srcN === 1 ? s0 : isOdd ? s0 * w0 + s1 * w1 + s2 * w2 : s0 * w0 + s1 * w1;
  }
  return dst;
}

describe('brushMipmapGenerator (Phase 5.1)', () => {
  it('computes exact mipLevelCount for POT and odd NPOT ABR dimensions', () => {
    expect(computeMipLevelCount(1, 1)).toBe(1);
    expect(computeMipLevelCount(512, 512)).toBe(10);
    expect(computeMipLevelCount(337, 511)).toBe(9);
    expect(computeMipLevelCount(337, 1)).toBe(9);
  });

  it('preserves exact energy and rightmost/bottommost pixels for odd NPOT dimensions (337x511)', () => {
    for (const srcN of [3, 5, 337, 511]) {
      const dstN = Math.floor(srcN / 2);
      const sourceContribution = new Float64Array(srcN);

      for (let i = 0; i < dstN; i += 1) {
        const [w0, w1, w2] = computePolyphase1DWeights(srcN, i);
        expect(w0 + w1 + w2).toBeCloseTo(1.0, 12);
        sourceContribution[i * 2]! += w0;
        sourceContribution[i * 2 + 1]! += w1;
        sourceContribution[i * 2 + 2]! += w2;
      }

      // Every single source texel including the final odd index (srcN - 1) contributes equal weight!
      const expectedWeight = dstN / srcN;
      for (let s = 0; s < srcN; s += 1) {
        expect(sourceContribution[s]).toBeCloseTo(expectedWeight, 12);
      }

      // Explicitly verify a single lit pixel on the rightmost/bottommost odd edge is never dropped
      const edgeImpulse = new Float32Array(srcN);
      edgeImpulse[srcN - 1] = 1.0;
      const downsampled = downsample1DPolyphaseReference(edgeImpulse);
      expect(downsampled[dstN - 1]).toBeCloseTo(expectedWeight, 6);

      // Verify constant field is preserved identically
      const constant = new Float32Array(srcN).fill(0.75);
      const downsampledConst = downsample1DPolyphaseReference(constant);
      for (let i = 0; i < dstN; i += 1) {
        expect(downsampledConst[i]).toBeCloseTo(0.75, 6);
      }
    }
  });

  it('encodes mipLevelCount - 1 render passes across mip levels in a single submit', () => {
    const viewCalls: Array<{ baseMipLevel?: number; mipLevelCount?: number }> = [];
    const renderPassCount = vi.fn();
    const submit = vi.fn();
    const writeBuffer = vi.fn();

    const device = {
      limits: { minUniformBufferOffsetAlignment: 256 },
      createBindGroupLayout: vi.fn(() => ({}) as GPUBindGroupLayout),
      createShaderModule: vi.fn(() => ({}) as GPUShaderModule),
      createPipelineLayout: vi.fn(() => ({}) as GPUPipelineLayout),
      createRenderPipeline: vi.fn(() => ({}) as GPURenderPipeline),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer),
      createBindGroup: vi.fn(() => ({}) as GPUBindGroup),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => {
          renderPassCount();
          return {
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            draw: vi.fn(),
            end: vi.fn(),
          };
        }),
        finish: vi.fn(() => ({}) as GPUCommandBuffer),
      })),
      queue: { writeBuffer, submit },
    } as unknown as GPUDevice;

    const texture = {
      createView: vi.fn((desc?: { baseMipLevel?: number; mipLevelCount?: number }) => {
        viewCalls.push(desc ?? {});
        return {} as GPUTextureView;
      }),
    } as unknown as GPUTexture;

    const mipLevels = computeMipLevelCount(337, 511); // 9 levels -> 8 passes
    generateTextureMipmaps(device, texture, 337, 511, mipLevels);

    expect(renderPassCount).toHaveBeenCalledTimes(mipLevels - 1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(writeBuffer).toHaveBeenCalledTimes(1);
    expect(viewCalls).toHaveLength((mipLevels - 1) * 2);
    expect(viewCalls[0]).toEqual({ baseMipLevel: 0, mipLevelCount: 1 });
    expect(viewCalls[1]).toEqual({ baseMipLevel: 1, mipLevelCount: 1 });
    expect(viewCalls[viewCalls.length - 2]).toEqual({ baseMipLevel: 7, mipLevelCount: 1 });
    expect(viewCalls[viewCalls.length - 1]).toEqual({ baseMipLevel: 8, mipLevelCount: 1 });
  });

  it('guards flat tips (roundness << 1) and near-1:1 tips with anti-anisotropic LOD', () => {
    // Upscaled or near 1:1 (min ratio < 1.5) strictly locks lod = 0
    expect(computeTextureMipLod(512, 512, 256, 256)).toBe(0);
    expect(computeTextureMipLod(512, 512, 400, 400)).toBe(0);
    expect(computeTextureMipLod(512, 512, 180, 180)).toBe(0); // 512 / 360 = 1.42 < 1.5

    // Flat brush (roundness = 0.15): major axis 512/400 = 1.28, minor axis 512/60 = 8.53
    // Must take MIN across axes so major axis never blurs!
    expect(computeTextureMipLod(512, 512, 200, 30)).toBe(0);

    // Strongly downscaled flat brush: major 1024/256 = 4.0, minor 1024/38.4 = 26.7 -> min = 4.0
    // lod = log2(4.0) - 0.5 = 1.5 (NOT log2(26.7) - 0.5 = 4.24!)
    expect(computeTextureMipLod(1024, 1024, 128, 19.2)).toBeCloseTo(1.5, 6);

    // Isotropic 4x downscale: 512px texture rendered at 128px diameter (half=64) -> ratio 4 -> lod 1.5
    expect(computeTextureMipLod(512, 512, 64, 64)).toBeCloseTo(1.5, 6);
  });
});
