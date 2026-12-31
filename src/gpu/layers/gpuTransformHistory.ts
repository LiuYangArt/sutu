import type { GpuLayerStore, TileCoord } from './GpuLayerStore';
import type { GpuStrokeHistoryTileApplyItem } from './GpuStrokeHistoryStore';
export function copyHistoryTiles(
  device: GPUDevice,
  layerStore: GpuLayerStore,
  transparentLayerTexture: GPUTexture,
  params: {
    group?: { layerId: string; tiles: GpuStrokeHistoryTileApplyItem[] }[];
    layerId: string;
    tiles: GpuStrokeHistoryTileApplyItem[];
  }
): TileCoord[] {
  if (params.tiles.length === 0) return [];

  const encoder = device.createCommandEncoder();
  const appliedTiles: TileCoord[] = [];

  for (const { layerId, tiles } of params.group ?? [params])
    for (const item of tiles) {
      const rect = layerStore.getTileRect(item.coord);
      if (rect.width <= 0 || rect.height <= 0) {
        if (params.group) throw new Error('Invalid transform group tile');
        continue;
      }

      const targetTile = layerStore.getOrCreateTile(layerId, item.coord);
      const sourceTexture = item.texture ?? transparentLayerTexture;
      encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: targetTile.texture }, [
        transparentLayerTexture.width,
        transparentLayerTexture.width,
        1,
      ]);

      appliedTiles.push(item.coord);
    }

  if (appliedTiles.length > 0) {
    device.queue.submit([encoder.finish()]);
    for (const { layerId, tiles } of params.group ?? [params])
      for (const { coord } of tiles) layerStore.setTilePinned(layerId, coord, true);
  }
  return appliedTiles;
}

const pipelines = new WeakMap<GPUDevice, GPUComputePipeline>();
export async function transformPixelsChanged(
  device: GPUDevice,
  before: GpuStrokeHistoryTileApplyItem[],
  after: GpuStrokeHistoryTileApplyItem[]
): Promise<boolean> {
  if (!before.length || before.length !== after.length)
    throw new Error('Incomplete transform history');
  let pipeline = pipelines.get(device);
  if (!pipeline) {
    const module = device.createShaderModule({
      code: `
      @group(0) @binding(0) var original:texture_2d<f32>;
      @group(0) @binding(1) var result:texture_2d<f32>;
      @group(0) @binding(2) var<storage,read_write> changed:atomic<u32>;
      @compute @workgroup_size(8,8)
      fn compare(@builtin(global_invocation_id) id:vec3<u32>){
        if(any(id.xy>=textureDimensions(result))){return;}
        if(any(textureLoad(original,id.xy,0)!=textureLoad(result,id.xy,0))){
          atomicStore(&changed,1u);
        }
      }`,
    });
    pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'compare' },
    });
    pipelines.set(device, pipeline);
  }
  const flag = device.createBuffer({
    size: 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const read = device.createBuffer({
    size: 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  let empty: GPUTexture | undefined;
  try {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    for (const [i, item] of after.entries()) {
      const previous = before[i]!;
      const result = item.texture;
      if (!result || item.coord.x !== previous.coord.x || item.coord.y !== previous.coord.y)
        throw new Error('Mismatched transform tiles');
      const original =
        previous.texture ??
        (empty ??= device.createTexture({
          size: [result.width, result.height],
          format: result.format,
          usage: GPUTextureUsage.TEXTURE_BINDING,
        }));
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: original.createView() },
            { binding: 1, resource: result.createView() },
            { binding: 2, resource: { buffer: flag } },
          ],
        })
      );
      pass.dispatchWorkgroups(Math.ceil(result.width / 8), Math.ceil(result.height / 8));
    }
    pass.end();
    encoder.copyBufferToBuffer(flag, 0, read, 0, 4);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    return new Uint32Array(read.getMappedRange())[0] === 1;
  } finally {
    read.destroy();
    flag.destroy();
    empty?.destroy();
  }
}
