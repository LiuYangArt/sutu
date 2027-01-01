import type { DisplayTable } from '../../packages/engine/displayLut';
import shader from './shaders/displayProof.wgsl?raw';
import { deferGpuResourceDestroy } from './utils/deferGpuResourceDestroy';

export function createDisplayProof(
  device: GPUDevice,
  format: GPUTextureFormat,
  table: DisplayTable
) {
  const { edge, rgba } = table;
  if (
    table.space !== 'srgb' ||
    table.version !== 1 ||
    ![17, 33, 65].includes(edge) ||
    rgba.length !== edge ** 3 * 4
  )
    throw Error('INVALID_LUT');
  const module = device.createShaderModule({ code: shader });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
  });
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  const size = [edge, edge, edge];
  const lut = device.createTexture({
    size,
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  try {
    device.queue.writeTexture(
      { texture: lut },
      rgba,
      { bytesPerRow: edge * 8, rowsPerImage: edge },
      size
    );
  } catch (error) {
    lut.destroy();
    throw error;
  }
  let surface: GPUTexture | undefined, group: GPUBindGroup | undefined;
  return {
    begin(width: number, height: number) {
      if (!surface || width !== surface.width || height !== surface.height) {
        const next = device.createTexture({
          size: [width, height],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        deferGpuResourceDestroy(device, surface);
        surface = next;
        group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: next.createView() },
            { binding: 1, resource: lut.createView() },
            { binding: 2, resource: sampler },
          ],
        });
      }
      return surface.createView();
    },
    encode(encoder: GPUCommandEncoder, view: GPUTextureView) {
      if (!group) throw Error('NO_FRAME');
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    },
    dispose() {
      deferGpuResourceDestroy(device, surface, lut);
      surface = undefined;
      group = undefined;
    },
  };
}
