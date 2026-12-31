import { GPUContext } from '../context';
import type { GpuTransformRenderParams } from '../types';
import {
  createCompactSelectionMask,
  getCompactSelectionMaskFromImageData,
  trimCompactAlpha,
} from '@/stores/compactSelectionMask';
import shader from '../shaders/transformSelectionMask.wgsl?raw';
import { transformMaskRegion } from './gpuCanvasRendererTransform';

const cache = new WeakMap<GPUDevice, GPUComputePipeline[]>();
// Comparison only. FP32 projection can disagree with JS at subpixel and triangle boundaries.
export async function compareTransformMask(
  input: ImageData,
  transform: GpuTransformRenderParams,
  reference: ImageData | null
) {
  const device = GPUContext.getInstance().device;
  const mask = getCompactSelectionMaskFromImageData(input);
  const src = transform.sourceBounds;
  if (!device || !mask?.bounds || !src || mask.isFullCanvasSolid || !transform.cells.length)
    return null;
  const dst = transformMaskRegion(transform, input.width, input.height);
  const { width, height } = dst;
  const bytesPerRow = Math.ceil(width / 256) * 256;
  const size = bytesPerRow * height;
  const limits = device.limits;
  if (
    !size ||
    Math.max(mask.bounds.width, mask.bounds.height, width, height) > limits.maxTextureDimension2D ||
    width * height * 4 > limits.maxStorageBufferBindingSize ||
    size > limits.maxBufferSize ||
    transform.cells.length > limits.maxComputeWorkgroupsPerDimension ||
    transform.cells.length * 80 > limits.maxStorageBufferBindingSize
  )
    return null;
  let pipelines = cache.get(device);
  if (!pipelines) {
    const module = device.createShaderModule({ code: shader });
    const compilation = await module.getCompilationInfo();
    const error = compilation.messages.find((m) => m.type === 'error');
    if (error) throw new Error(error.message);
    pipelines = ['raster', 'pack'].map((entryPoint) =>
      device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } })
    );
    cache.set(device, pipelines);
  }
  const resources: (GPUBuffer | GPUTexture)[] = [];
  function buffer(n: number, usage: GPUBufferUsageFlags) {
    const b = device!.createBuffer({ size: n, usage });
    resources.push(b);
    return b;
  }
  try {
    const source = device.createTexture({
      size: [mask.bounds.width, mask.bounds.height],
      format: 'r8uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    resources.push(source);
    device.queue.writeTexture(
      { texture: source },
      mask.alpha as GPUAllowSharedBufferSource,
      { bytesPerRow: mask.bounds.width },
      [mask.bounds.width, mask.bounds.height]
    );
    const packed = device.createTexture({
      size: [Math.ceil(width / 4), height],
      format: 'rgba8uint',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    resources.push(packed);
    const header = new Uint32Array([
      input.width,
      input.height,
      mask.bounds.x,
      mask.bounds.y,
      dst.x,
      dst.y,
      width,
      height,
      0,
      0,
      0,
      0,
    ]);
    new Float32Array(header.buffer).set([src.left, src.top, src.right, src.bottom], 8);
    const constants = buffer(48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(constants, 0, header);
    const data = new Float32Array(transform.cells.length * 20);
    transform.cells.forEach(({ inverseMatrix: m, destinationQuad: q }, i) => {
      for (let row = 0; row < 3; row++) data.set(m.slice(row * 3, row * 3 + 3), i * 20 + row * 4);
      data.set(q, i * 20 + 12);
    });
    const cells = buffer(data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(cells, 0, data);
    const coverage = buffer(width * height * 4, GPUBufferUsage.STORAGE);
    const readback = buffer(size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const encoder = device.createCommandEncoder();
    const bindings = [
      { buffer: constants },
      source.createView(),
      { buffer: cells },
      { buffer: coverage },
      packed.createView(),
    ];
    pipelines.forEach((pipeline, i) => {
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: (i ? [0, 3, 4] : [0, 1, 2, 3]).map((binding) => ({
            binding,
            resource: bindings[binding]!,
          })),
        })
      );
      if (i) pass.dispatchWorkgroups(Math.ceil(width / 32), Math.ceil(height / 8));
      else
        pass.dispatchWorkgroups(
          transform.cells.length,
          Math.min(1024, Math.ceil((width * height) / (64 * transform.cells.length)))
        );
      pass.end();
    });
    encoder.copyTextureToBuffer({ texture: packed }, { buffer: readback, bytesPerRow }, [
      Math.ceil(width / 4),
      height,
    ]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readback.getMappedRange());
    const alpha = new Uint8Array(width * height);
    for (let y = 0; y < height; y++)
      alpha.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width), y * width);
    readback.unmap();
    const result = trimCompactAlpha(
      createCompactSelectionMask(input.width, input.height, dst, alpha)
    );
    const expected = getCompactSelectionMaskFromImageData(reference);
    let differences = 0;
    if (JSON.stringify(result.bounds) !== JSON.stringify(expected?.bounds ?? null))
      differences = -1;
    else
      for (let i = 0; i < result.alpha.length; i++)
        if (result.alpha[i] !== expected?.alpha[i]) differences++;
    return { differences, bytes: size };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
