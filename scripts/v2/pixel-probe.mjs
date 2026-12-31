// Only invoked from the first explicit export of an isolated synthetic workload.
export async function inspectTile(device, texture, rect, output) {
  for (const [x, y] of [
    [2914, 2540],
    [2945, 2591],
  ]) {
    const u = x - rect.originX,
      v = y - rect.originY;
    if (u < 0 || v < 0 || u >= rect.width || v >= rect.height) continue;
    const row = { x, y, format: texture.format };
    output.push(row);
    if (texture.format !== 'rgba8unorm') continue;
    const module = device.createShaderModule({
      code: `
 @group(0) @binding(0) var src:texture_2d<f32>;
 @group(0) @binding(1) var linearSampler:sampler;
 @group(0) @binding(2) var dest:texture_storage_2d<rgba8unorm, write>;
 @compute @workgroup_size(1) fn main(){
  let pos=vec2i(${u},${v});
  let uv=(vec2f(pos)+vec2f(0.5))/vec2f(textureDimensions(src));
  textureStore(dest,vec2i(0,0),textureLoad(src,pos,0));
  textureStore(dest,vec2i(1,0),textureSampleLevel(src,linearSampler,uv,0.0));
  textureStore(dest,vec2i(2,0),vec4f(138.49,138.50,138.51,255.0)/255.0);
 }`,
    });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const dest = device.createTexture({
      size: [3, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const buffer = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture, origin: [u, v] }, { buffer }, [1, 1]);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: texture.createView() },
            {
              binding: 1,
              resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
            },
            { binding: 2, resource: dest.createView() },
          ],
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyTextureToBuffer({ texture: dest }, { buffer, offset: 4 }, [3, 1]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(buffer.getMappedRange());
      for (const [i, key] of ['raw', 'load', 'center', 'boundary'].entries())
        row[key] = Array.from(bytes.slice(i * 4, i * 4 + 4));
    } finally {
      buffer.destroy();
      dest.destroy();
    }
  }
}
