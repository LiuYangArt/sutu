import base from '../shaders/tileTransformComposite.wgsl?raw';
import vertex from '../shaders/tileWarpMesh.wgsl?raw';
import type { GpuTransformRenderParams } from '../types';
import type { TileRect } from './GpuLayerStore';
import type { TileDrawRegion } from './dirtyTileClip';

export function warpIndices(columns: number, rows: number) {
  const count = 6 * rows * columns;
  const data =
    (columns + 1) * (rows + 1) <= 65536 ? new Uint16Array(count) : new Uint32Array(count);
  let index = 0;
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < columns; x++) {
      const tl = y * (columns + 1) + x,
        bl = tl + columns + 1;
      data.set([tl, tl + 1, bl, tl + 1, bl + 1, bl], index);
      index += 6;
    }
  return data;
}
type Geometry = {
  index: GPUBuffer;
  vertex: GPUBuffer;
  count: number;
  format: GPUIndexFormat;
  last?: Float32Array;
};
const devices = new WeakMap<GPUDevice, Map<string, Geometry>>();
const pipelines = new WeakMap<GPUBindGroupLayout, GPURenderPipeline>();
export function drawWarpMesh(
  device: GPUDevice,
  layout: GPUBindGroupLayout,
  target: GPUTexture,
  pass: GPURenderPassEncoder,
  mesh: NonNullable<GpuTransformRenderParams['mesh']>,
  tile: TileRect,
  clip: TileDrawRegion,
  group: GPUBindGroup,
  offset: number
) {
  const b = mesh.bounds;
  if (
    tile.originX >= b.right ||
    tile.originY >= b.bottom ||
    tile.originX + tile.width <= b.left ||
    tile.originY + tile.height <= b.top
  )
    return;
  let pipeline = pipelines.get(layout);
  if (!pipeline) {
    const module = device.createShaderModule({ code: base + vertex });
    const blend: GPUBlendComponent = {
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add',
    };
    pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: {
        module,
        entryPoint: 'warp_vertex',
        constants: { tile_extent: target.width },
        buffers: [
          { arrayStride: 16, attributes: [{ format: 'float32x4', offset: 0, shaderLocation: 0 }] },
        ],
      },
      fragment: {
        module,
        entryPoint: 'warp_fragment',
        targets: [{ format: target.format, blend: { color: blend, alpha: blend } }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    pipelines.set(layout, pipeline);
  }
  let cache = devices.get(device);
  if (!cache) {
    cache = new Map();
    devices.set(device, cache);
  }
  const key = mesh.columns + 'x' + mesh.rows;
  let geo = cache.get(key);
  if (!geo) {
    const data = warpIndices(mesh.columns, mesh.rows);
    const index = device.createBuffer({
      size: data.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(index, 0, data);
    const vertex = device.createBuffer({
      size: mesh.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    geo = {
      index,
      vertex,
      count: data.length,
      format: data.BYTES_PER_ELEMENT === 2 ? 'uint16' : 'uint32',
    };
    cache.set(key, geo);
  }
  if (geo.last !== mesh.vertices) {
    device.queue.writeBuffer(geo.vertex, 0, mesh.vertices as GPUAllowSharedBufferSource);
    geo.last = mesh.vertices;
  }
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group, [offset]);
  pass.setViewport(0, 0, target.width, target.height, 0, 1);
  pass.setScissorRect(clip.x, clip.y, clip.width, clip.height);
  pass.setVertexBuffer(0, geo.vertex);
  pass.setIndexBuffer(geo.index, geo.format);
  pass.drawIndexed(geo.count, 1, 0, 0, tile.originY * 65536 + tile.originX);
}
