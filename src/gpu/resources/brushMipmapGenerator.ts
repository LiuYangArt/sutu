/**
 * brushMipmapGenerator - Energy-conserving GPU mipmap generator for brush tip textures.
 *
 * ABR brush tips frequently use non-power-of-two odd dimensions (e.g. 337x511).
 * A naive 2x2 integer downsample drops the rightmost/bottommost row/column and
 * introduces energy loss and boundary shift. This module uses an exact separable
 * polyphase box filter (2 taps for even axes, 3 area-weighted taps for odd axes)
 * so every source texel contributes equal total weight to the next mip level.
 */

const MIPMAP_POLYPHASE_WGSL = /* wgsl */ `
struct MipUniforms {
  src_size: vec2<u32>,
  dst_size: vec2<u32>,
};

@group(0) @binding(0) var<uniform> uniforms: MipUniforms;
@group(0) @binding(1) var src_tex: texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  return vec4<f32>(positions[vid], 0.0, 1.0);
}

fn polyphase_weights_1d(src_n: u32, dst_n: u32, dst_i: u32) -> vec3<f32> {
  if (src_n <= 1u) {
    return vec3<f32>(1.0, 0.0, 0.0);
  }
  if ((src_n & 1u) == 0u) {
    return vec3<f32>(0.5, 0.5, 0.0);
  }
  let inv_src = 1.0 / f32(src_n);
  let w0 = f32(dst_n - dst_i) * inv_src;
  let w1 = f32(dst_n) * inv_src;
  let w2 = f32(dst_i + 1u) * inv_src;
  return vec3<f32>(w0, w1, w2);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dst_x = u32(pos.x);
  let dst_y = u32(pos.y);

  let wx = polyphase_weights_1d(uniforms.src_size.x, uniforms.dst_size.x, dst_x);
  let wy = polyphase_weights_1d(uniforms.src_size.y, uniforms.dst_size.y, dst_y);

  let max_x = i32(uniforms.src_size.x) - 1;
  let max_y = i32(uniforms.src_size.y) - 1;

  let sx0 = min(i32(dst_x * 2u), max_x);
  let sx1 = min(sx0 + 1, max_x);
  let sx2 = min(sx0 + 2, max_x);

  let sy0 = min(i32(dst_y * 2u), max_y);
  let sy1 = min(sy0 + 1, max_y);
  let sy2 = min(sy0 + 2, max_y);

  let tap_count_x = select(2u, 3u, (uniforms.src_size.x > 1u) && ((uniforms.src_size.x & 1u) != 0u));
  let tap_count_y = select(2u, 3u, (uniforms.src_size.y > 1u) && ((uniforms.src_size.y & 1u) != 0u));

  let xs = array<i32, 3>(sx0, sx1, sx2);
  let ys = array<i32, 3>(sy0, sy1, sy2);
  let wxs = array<f32, 3>(wx.x, wx.y, wx.z);
  let wys = array<f32, 3>(wy.x, wy.y, wy.z);

  var acc = vec4<f32>(0.0);
  let y_iters = select(1u, tap_count_y, uniforms.src_size.y > 1u);
  let x_iters = select(1u, tap_count_x, uniforms.src_size.x > 1u);

  for (var iy = 0u; iy < y_iters; iy = iy + 1u) {
    let wy_i = wys[iy];
    var row = vec4<f32>(0.0);
    for (var ix = 0u; ix < x_iters; ix = ix + 1u) {
      row = row + textureLoad(src_tex, vec2<i32>(xs[ix], ys[iy]), 0) * wxs[ix];
    }
    acc = acc + row * wy_i;
  }

  return acc;
}
`;

const MAX_MIP_LEVELS = 16;
const MIP_UNIFORM_BYTES = 16;

interface CachedMipmapResources {
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  uniformStride: number;
  uniformScratch: ArrayBuffer;
  uniformScratchView: DataView;
}

const deviceResourceCache = new WeakMap<GPUDevice, CachedMipmapResources>();

function alignTo(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

/**
 * Compute WebGPU mipLevelCount for a 2D texture of size [width, height].
 */
export function computeMipLevelCount(width: number, height: number): number {
  const maxDim = Math.max(1, Math.floor(width), Math.floor(height));
  return Math.floor(Math.log2(maxDim)) + 1;
}

/**
 * Compute exact area-conserving 1D polyphase downsample weights for dstIndex
 * when downsampling from srcSize to dstSize = max(1, floor(srcSize / 2)).
 *
 * For odd srcSize = 2 * dstSize + 1, every source texel accumulates total
 * weight dstSize / srcSize across all destination pixels (including the final
 * odd column/row at srcSize - 1).
 */
export function computePolyphase1DWeights(
  srcSize: number,
  dstIndex: number
): [number, number, number] {
  const srcN = Math.max(1, Math.floor(srcSize));
  if (srcN <= 1) {
    return [1, 0, 0];
  }
  if ((srcN & 1) === 0) {
    return [0.5, 0.5, 0];
  }
  const dstN = Math.max(1, Math.floor(srcN / 2));
  const i = Math.max(0, Math.min(dstN - 1, Math.floor(dstIndex)));
  return [(dstN - i) / srcN, dstN / srcN, (i + 1) / srcN];
}

function getOrCreateMipmapResources(device: GPUDevice): CachedMipmapResources {
  let cached = deviceResourceCache.get(device);
  if (cached) {
    return cached;
  }

  const minAlignment = device.limits?.minUniformBufferOffsetAlignment ?? 256;
  const uniformStride = alignTo(MIP_UNIFORM_BYTES, minAlignment);
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'Brush Mipmap Generator BindGroupLayout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' },
      },
    ],
  });

  const module = device.createShaderModule({
    label: 'Brush Mipmap Generator Polyphase Shader',
    code: MIPMAP_POLYPHASE_WGSL,
  });

  const pipeline = device.createRenderPipeline({
    label: 'Brush Mipmap Generator Pipeline',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    vertex: {
      module,
      entryPoint: 'vs_main',
    },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{ format: 'rgba8unorm' }],
    },
    primitive: {
      topology: 'triangle-list',
    },
  });

  const uniformBuffer = device.createBuffer({
    label: 'Brush Mipmap Generator Uniforms',
    size: uniformStride * MAX_MIP_LEVELS,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const uniformScratch = new ArrayBuffer(uniformStride * MAX_MIP_LEVELS);
  const uniformScratchView = new DataView(uniformScratch);

  cached = {
    pipeline,
    bindGroupLayout,
    uniformBuffer,
    uniformStride,
    uniformScratch,
    uniformScratchView,
  };
  deviceResourceCache.set(device, cached);
  return cached;
}

/**
 * Generate mip levels 1..(mipLevelCount - 1) for an uploaded rgba8unorm brush texture.
 * Texture must be created with TEXTURE_BINDING | RENDER_ATTACHMENT usage.
 */
export function generateTextureMipmaps(
  device: GPUDevice,
  texture: GPUTexture,
  width: number,
  height: number,
  mipLevelCount: number
): void {
  if (mipLevelCount <= 1) {
    return;
  }

  const levelsToBuild = Math.min(mipLevelCount - 1, MAX_MIP_LEVELS);
  const resources = getOrCreateMipmapResources(device);

  let srcW = Math.max(1, Math.floor(width));
  let srcH = Math.max(1, Math.floor(height));
  for (let i = 0; i < levelsToBuild; i += 1) {
    const dstW = Math.max(1, Math.floor(srcW / 2));
    const dstH = Math.max(1, Math.floor(srcH / 2));
    const offset = i * resources.uniformStride;
    resources.uniformScratchView.setUint32(offset + 0, srcW, true);
    resources.uniformScratchView.setUint32(offset + 4, srcH, true);
    resources.uniformScratchView.setUint32(offset + 8, dstW, true);
    resources.uniformScratchView.setUint32(offset + 12, dstH, true);
    srcW = dstW;
    srcH = dstH;
  }

  device.queue.writeBuffer(
    resources.uniformBuffer,
    0,
    resources.uniformScratch,
    0,
    levelsToBuild * resources.uniformStride
  );

  const encoder = device.createCommandEncoder({
    label: 'Brush Mipmap Generation Encoder',
  });

  for (let level = 1; level <= levelsToBuild; level += 1) {
    const srcView = texture.createView({
      baseMipLevel: level - 1,
      mipLevelCount: 1,
    });
    const dstView = texture.createView({
      baseMipLevel: level,
      mipLevelCount: 1,
    });

    const bindGroup = device.createBindGroup({
      label: `Brush Mipmap BindGroup L${level}`,
      layout: resources.bindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: resources.uniformBuffer,
            offset: 0,
            size: resources.uniformStride,
          },
        },
        { binding: 1, resource: srcView },
      ],
    });

    const pass = encoder.beginRenderPass({
      label: `Brush Mipmap Pass L${level}`,
      colorAttachments: [
        {
          view: dstView,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
    });
    pass.setPipeline(resources.pipeline);
    pass.setBindGroup(0, bindGroup, [(level - 1) * resources.uniformStride]);
    pass.draw(3, 1, 0, 0);
    pass.end();
  }

  device.queue.submit([encoder.finish()]);
}
