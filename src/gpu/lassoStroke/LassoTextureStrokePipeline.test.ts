import { describe, expect, it, vi } from 'vitest';
import { LassoTextureStrokePipeline } from './LassoTextureStrokePipeline';

describe('LassoTextureStrokePipeline', () => {
  it('configures premultiplied alpha-over and loads accumulated pixels', async () => {
    vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2, VERTEX: 4 });
    vi.stubGlobal('GPUTextureUsage', {
      TEXTURE_BINDING: 1,
      COPY_DST: 2,
      RENDER_ATTACHMENT: 4,
    });
    let descriptor: GPURenderPipelineDescriptor | null = null;
    let renderPassDescriptor: GPURenderPassDescriptor | null = null;
    const pass = {
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      setVertexBuffer: vi.fn(),
      draw: vi.fn(),
      end: vi.fn(),
    };
    const device = {
      createShaderModule: vi.fn(() => ({})),
      createRenderPipeline: vi.fn((value: GPURenderPipelineDescriptor) => {
        descriptor = value;
        return { getBindGroupLayout: vi.fn(() => ({})) };
      }),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createTexture: vi.fn(),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: (value: GPURenderPassDescriptor) => {
          renderPassDescriptor = value;
          return pass;
        },
        finish: vi.fn(() => ({})),
      })),
      queue: { writeBuffer: vi.fn(), submit: vi.fn(), copyExternalImageToTexture: vi.fn() },
    } as unknown as GPUDevice;
    const pipeline = new LassoTextureStrokePipeline(device, 'rgba16float');
    const texture = {
      id: 'radial-grain',
      maskUrl: '/mask.png',
      colorNoiseUrl: '/noise.png',
    } as const;
    const gpuTexture = { createView: vi.fn(() => ({})), destroy: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      blob: async () => new Blob(),
    } as Response);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 8, height: 8, close: vi.fn() }))
    );
    vi.mocked(device.createTexture).mockReturnValue(gpuTexture as unknown as GPUTexture);
    await pipeline.prewarm(texture);
    expect(device.createTexture).toHaveBeenCalledTimes(2);
    for (const [loadedTexture] of vi.mocked(device.createTexture).mock.calls) {
      expect((loadedTexture as GPUTextureDescriptor).usage).toBe(7);
    }
    pipeline.render(
      gpuTexture as unknown as GPUTexture,
      [
        { x: 0, y: 0, u: 0, v: 0, pressure: 1, pointIndex: 0 },
        { x: 1, y: 0, u: 1, v: 0, pressure: 1, pointIndex: 1 },
        { x: 0, y: 1, u: 0, v: 1, pressure: 1, pointIndex: 2 },
      ],
      {
        color: '#000000',
        opacity: 1,
        size: 20,
        strokeTime: 1,
        jitter: 0.44,
        colorStroke: 1,
        constrainToLasso: false,
        texture,
      },
      256,
      256,
      [0.25, 0.75]
    );
    const target = (descriptor!.fragment as GPUFragmentState).targets![0]!;
    expect(target!.blend!.color).toMatchObject({
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
    });
    expect(renderPassDescriptor!.colorAttachments[0]!.loadOp).toBe('load');
    expect(pass.draw).toHaveBeenCalledWith(3);
    const uniformWrite = vi
      .mocked(device.queue.writeBuffer)
      .mock.calls.find((call) => call[2] instanceof Float32Array && call[2].length === 16);
    expect(Array.from(uniformWrite![2] as Float32Array).slice(8, 12)).toEqual([0.25, 0.75, 0, 0]);
    expect(vi.mocked(device.createSampler).mock.calls[0]![0]).toMatchObject({
      magFilter: 'nearest',
      minFilter: 'nearest',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
  });
});
