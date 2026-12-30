import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type { Rect } from '@/utils/strokeBuffer';
import {
  SPARSE_SCRATCH_TILE_SIZE,
  type SparseScratchPlane,
} from '@/gpu/resources/SparseScratchPool';
import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import type { LassoTextureVertex } from './lassoTessellation';

const LASSO_UNIFORM_BYTES = 64;
const INITIAL_LASSO_UNIFORM_SLOTS = 64;

export interface LassoTextureRenderSettings {
  color: string;
  opacity: number;
  size: number;
  subd?: number;
  strokeTime: number;
  jitter: number;
  colorStroke: number;
  constrainToLasso: boolean;
  texture: ToolTextureDefinition;
}

const SHADER = /* wgsl */ `
struct Uniforms { canvasOpacity: vec4f, color: vec4f, randomOffset: vec4f, variation: vec4f }
struct Input { @location(0) position: vec2f, @location(1) uv: vec2f, @location(2) pressure: f32, @location(3) pointIndex: f32 }
struct Output { @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) pressure: f32, @location(2) pointIndex: f32 }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var maskTexture: texture_2d<f32>;
@group(0) @binding(2) var maskSampler: sampler;
@group(0) @binding(3) var colorTexture: texture_2d<f32>;
@group(0) @binding(4) var colorSampler: sampler;
fn hashU32(input: u32) -> u32 {
  var value = input;
  value += value << 10u;
  value ^= value >> 6u;
  value += value << 3u;
  value ^= value >> 11u;
  value += value << 15u;
  return value;
}
fn hashVec2(value: vec2u) -> u32 {
  return hashU32(value.x ^ hashU32(value.y));
}
fn floatConstruct(input: u32) -> f32 {
  let mantissa = (input & 0x007fffffu) | 0x3f800000u;
  return bitcast<f32>(mantissa) - 1.0;
}
fn randomVec2(value: vec2f) -> f32 {
  return floatConstruct(hashVec2(bitcast<vec2u>(value)));
}
fn random2dTo3d(value: vec2f) -> vec3f {
  return vec3f(
    randomVec2(value),
    randomVec2(value + vec2f(1.234, 5.678)),
    randomVec2(value + vec2f(9.012, 3.456))
  );
}
fn vibrantColorDelta(noise01: vec3f) -> vec3f {
  let delta = noise01 - vec3f(0.5);
  let luminance = dot(delta, vec3f(0.2125, 0.7154, 0.0721));
  return mix(vec3f(luminance), delta, uniforms.variation.z);
}
@vertex fn vs_main(input: Input) -> Output {
  var output: Output;
  let tileOrigin = vec2f(uniforms.canvasOpacity.w, uniforms.color.w);
  output.position = vec4f(
    (input.position.x - tileOrigin.x) / uniforms.canvasOpacity.x * 2.0 - 1.0,
    1.0 - (input.position.y - tileOrigin.y) / uniforms.canvasOpacity.y * 2.0,
    0.0,
    1.0
  );
  output.uv = input.uv;
  output.pressure = input.pressure;
  output.pointIndex = input.pointIndex;
  return output;
}
@fragment fn fs_main(input: Output) -> @location(0) vec4f {
  let noise = textureSample(
    colorTexture,
    colorSampler,
    input.uv * vec2f(0.022, 0.026) + uniforms.randomOffset.xy * 0.2
  );
  let distortionAmount = 0.54;
  let textureFit = vec2f(-2.21, -3.0) / (1.0 + 0.45 * distortionAmount);
  let textureUv = (input.uv - vec2f(0.5)) / textureFit + vec2f(0.5);
  let distortedUv = textureUv + (noise.rg - vec2f(0.5)) * distortionAmount * 2.0;
  let mask = textureSample(maskTexture, maskSampler, distortedUv);
  let alpha = clamp(mask.a * uniforms.canvasOpacity.z * input.pressure, 0.0, 1.0);
  let jitterScale = uniforms.variation.x * 0.5;
  let strokeDelta = vibrantColorDelta(random2dTo3d(uniforms.randomOffset.xy));
  let strokeColor = uniforms.color.rgb + strokeDelta * uniforms.variation.y * jitterScale;
  let rgb = clamp(strokeColor + vibrantColorDelta(noise.rgb) * 0.29 * jitterScale * 6.0, vec3f(0.0), vec3f(1.0));
  return vec4f(rgb * alpha, alpha);
}`;

interface TexturePair {
  mask: GPUTexture;
  color: GPUTexture;
  bindGroup: GPUBindGroup;
}

function rgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

export class LassoTextureStrokePipeline {
  private readonly pipeline: GPURenderPipeline;
  private readonly bindGroupLayout: GPUBindGroupLayout | null;
  private readonly usesDynamicUniformOffset: boolean;
  private uniformBuffer: GPUBuffer;
  private readonly uniformStride: number;
  private uniformSlots = INITIAL_LASSO_UNIFORM_SLOTS;
  private readonly maskSampler: GPUSampler;
  private readonly colorSampler: GPUSampler;
  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacity = 0;
  private readonly textures = new Map<string, TexturePair>();
  private readonly pendingTextures = new Map<string, Promise<TexturePair>>();

  constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat
  ) {
    const module = device.createShaderModule({
      label: 'Lasso Texture Stroke Shader',
      code: SHADER,
    });
    const alignment = device.limits?.minUniformBufferOffsetAlignment ?? 256;
    this.uniformStride = Math.ceil(LASSO_UNIFORM_BYTES / alignment) * alignment;
    this.usesDynamicUniformOffset =
      typeof device.createBindGroupLayout === 'function' &&
      typeof device.createPipelineLayout === 'function' &&
      typeof GPUShaderStage !== 'undefined';

    if (this.usesDynamicUniformOffset) {
      this.bindGroupLayout = device.createBindGroupLayout({
        label: 'Lasso Texture Stroke Bind Group Layout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true },
          },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        ],
      });
    } else {
      this.bindGroupLayout = null;
    }

    this.pipeline = device.createRenderPipeline({
      label: 'Lasso Texture Stroke Pipeline',
      layout: this.bindGroupLayout
        ? device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] })
        : 'auto',
      vertex: {
        module,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x2' },
              { shaderLocation: 1, offset: 8, format: 'float32x2' },
              { shaderLocation: 2, offset: 16, format: 'float32' },
              { shaderLocation: 3, offset: 20, format: 'float32' },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.uniformBuffer = device.createBuffer({
      label: 'Lasso Texture Uniforms',
      size: this.usesDynamicUniformOffset
        ? this.uniformStride * this.uniformSlots
        : LASSO_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.maskSampler = device.createSampler({
      magFilter: 'nearest',
      minFilter: 'nearest',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.colorSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
    });
  }

  private createPairBindGroup(mask: GPUTexture, color: GPUTexture): GPUBindGroup {
    const layout = this.bindGroupLayout ?? this.pipeline.getBindGroupLayout(0);
    return this.device.createBindGroup({
      layout,
      entries: [
        {
          binding: 0,
          resource: this.usesDynamicUniformOffset
            ? { buffer: this.uniformBuffer, offset: 0, size: LASSO_UNIFORM_BYTES }
            : { buffer: this.uniformBuffer },
        },
        { binding: 1, resource: mask.createView() },
        { binding: 2, resource: this.maskSampler },
        { binding: 3, resource: color.createView() },
        { binding: 4, resource: this.colorSampler },
      ],
    });
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    if (!this.usesDynamicUniformOffset || requiredSlots <= this.uniformSlots) return;
    let nextSlots = this.uniformSlots;
    while (nextSlots < requiredSlots) nextSlots *= 2;
    const prev = this.uniformBuffer;
    this.uniformSlots = nextSlots;
    this.uniformBuffer = this.device.createBuffer({
      label: 'Lasso Texture Uniforms',
      size: this.uniformStride * this.uniformSlots,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    deferGpuResourceDestroy(this.device, prev);
    for (const pair of this.textures.values()) {
      pair.bindGroup = this.createPairBindGroup(pair.mask, pair.color);
    }
  }

  async prewarm(texture: ToolTextureDefinition): Promise<void> {
    await this.loadPair(texture);
  }

  renderToSparsePlane(
    plane: SparseScratchPlane,
    vertices: readonly LassoTextureVertex[],
    settings: LassoTextureRenderSettings,
    bounds: Rect,
    logicalWidth: number,
    logicalHeight: number,
    renderScale: number,
    randomOffset: readonly [number, number]
  ): void {
    if (vertices.length === 0) return;
    const pair = this.textures.get(settings.texture.id);
    if (!pair) throw new Error(`Lasso texture is not ready: ${settings.texture.id}`);

    const scale = renderScale > 0 && Number.isFinite(renderScale) ? renderScale : 1.0;
    const tileSize = plane.tileSize || SPARSE_SCRATCH_TILE_SIZE;
    const texW = Math.max(1, Math.floor(logicalWidth * scale));
    const texH = Math.max(1, Math.floor(logicalHeight * scale));
    const minTexX = Math.max(0, Math.floor(bounds.left * scale));
    const minTexY = Math.max(0, Math.floor(bounds.top * scale));
    const maxTexX = Math.min(texW, Math.ceil(bounds.right * scale));
    const maxTexY = Math.min(texH, Math.ceil(bounds.bottom * scale));
    if (maxTexX <= minTexX || maxTexY <= minTexY) return;

    const sx0 = Math.floor(minTexX / tileSize);
    const sy0 = Math.floor(minTexY / tileSize);
    const sx1 = Math.floor((maxTexX - 1) / tileSize);
    const sy1 = Math.floor((maxTexY - 1) / tileSize);
    const tileCoords: Array<{ sx: number; sy: number }> = [];
    for (let sy = sy0; sy <= sy1; sy += 1) {
      for (let sx = sx0; sx <= sx1; sx += 1) {
        tileCoords.push({ sx, sy });
      }
    }
    if (tileCoords.length === 0) return;

    const data = new Float32Array(vertices.length * 6);
    vertices.forEach((vertex, index) =>
      data.set(
        [vertex.x, vertex.y, vertex.u, vertex.v, vertex.pressure, vertex.pointIndex],
        index * 6
      )
    );
    this.ensureCapacity(data.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, data);

    this.ensureUniformSlotCapacity(tileCoords.length);
    const [r, g, b] = rgb(settings.color);
    const logicalWindowSize = tileSize / scale;
    const strideFloats = this.uniformStride / 4;
    const uniformStaging = new Float32Array(tileCoords.length * strideFloats);
    for (let i = 0; i < tileCoords.length; i += 1) {
      const { sx, sy } = tileCoords[i]!;
      uniformStaging.set(
        [
          logicalWindowSize,
          logicalWindowSize,
          Math.max(0, Math.min(1, settings.opacity)),
          (sx * tileSize) / scale,
          r,
          g,
          b,
          (sy * tileSize) / scale,
          randomOffset[0],
          randomOffset[1],
          0,
          0,
          Math.max(0, Math.min(1, settings.jitter)),
          Math.max(0, Math.min(1, settings.colorStroke)),
          2,
          0,
        ],
        i * strideFloats
      );
    }
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniformStaging);

    const encoder = this.device.createCommandEncoder({
      label: 'Lasso Texture Stroke Sparse Encoder',
    });
    for (let i = 0; i < tileCoords.length; i += 1) {
      const { sx, sy } = tileCoords[i]!;
      const tile = plane.getOrAllocateTile(sx, sy, encoder);
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: tile.view, loadOp: 'load', storeOp: 'store' }],
      });
      pass.setPipeline(this.pipeline);
      if (this.usesDynamicUniformOffset) {
        pass.setBindGroup(0, pair.bindGroup, [i * this.uniformStride]);
      } else {
        pass.setBindGroup(0, pair.bindGroup);
      }
      pass.setVertexBuffer(0, this.vertexBuffer!);
      pass.draw(vertices.length);
      pass.end();
    }
    this.device.queue.submit([encoder.finish()]);
  }

  render(
    target: GPUTexture,
    vertices: readonly LassoTextureVertex[],
    settings: LassoTextureRenderSettings,
    width: number,
    height: number,
    randomOffset: readonly [number, number],
    viewportWidth?: number,
    viewportHeight?: number
  ): void {
    if (vertices.length === 0) return;
    const pair = this.textures.get(settings.texture.id);
    if (!pair) throw new Error(`Lasso texture is not ready: ${settings.texture.id}`);
    const data = new Float32Array(vertices.length * 6);
    vertices.forEach((vertex, index) =>
      data.set(
        [vertex.x, vertex.y, vertex.u, vertex.v, vertex.pressure, vertex.pointIndex],
        index * 6
      )
    );
    this.ensureCapacity(data.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, data);
    const [r, g, b] = rgb(settings.color);
    this.device.queue.writeBuffer(
      this.uniformBuffer,
      0,
      new Float32Array([
        width,
        height,
        Math.max(0, Math.min(1, settings.opacity)),
        0,
        r,
        g,
        b,
        0,
        randomOffset[0],
        randomOffset[1],
        0,
        0,
        Math.max(0, Math.min(1, settings.jitter)),
        Math.max(0, Math.min(1, settings.colorStroke)),
        2,
        0,
      ])
    );
    const encoder = this.device.createCommandEncoder({ label: 'Lasso Texture Stroke Encoder' });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target.createView(), loadOp: 'load', storeOp: 'store' }],
    });
    if (
      viewportWidth &&
      viewportHeight &&
      typeof target.width === 'number' &&
      typeof target.height === 'number' &&
      (viewportWidth < target.width || viewportHeight < target.height)
    ) {
      pass.setViewport(0, 0, viewportWidth, viewportHeight, 0, 1);
    }
    pass.setPipeline(this.pipeline);
    if (this.usesDynamicUniformOffset) {
      pass.setBindGroup(0, pair.bindGroup, [0]);
    } else {
      pass.setBindGroup(0, pair.bindGroup);
    }
    pass.setVertexBuffer(0, this.vertexBuffer!);
    pass.draw(vertices.length);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    this.vertexBuffer?.destroy();
    this.uniformBuffer.destroy();
    for (const pair of this.textures.values()) {
      pair.mask.destroy();
      pair.color.destroy();
    }
    this.textures.clear();
    this.pendingTextures.clear();
  }

  private ensureCapacity(bytes: number): void {
    if (this.vertexBuffer && bytes <= this.vertexCapacity) return;
    this.vertexBuffer?.destroy();
    this.vertexCapacity = Math.max(1024, bytes, this.vertexCapacity * 2);
    this.vertexBuffer = this.device.createBuffer({
      label: 'Lasso Texture Vertices',
      size: this.vertexCapacity,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
  }

  private loadPair(definition: ToolTextureDefinition): Promise<TexturePair> {
    const cached = this.textures.get(definition.id);
    if (cached) return Promise.resolve(cached);
    const pending = this.pendingTextures.get(definition.id);
    if (pending) return pending;
    const request = Promise.all([
      this.loadTexture(definition.maskUrl, `${definition.id} Mask`),
      this.loadTexture(definition.colorNoiseUrl, `${definition.id} Color`),
    ])
      .then(([mask, color]) => {
        const pair = {
          mask,
          color,
          bindGroup: this.createPairBindGroup(mask, color),
        };
        this.textures.set(definition.id, pair);
        return pair;
      })
      .finally(() => this.pendingTextures.delete(definition.id));
    this.pendingTextures.set(definition.id, request);
    return request;
  }

  private async loadTexture(url: string, label: string): Promise<GPUTexture> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to load ${label}`);
    const bitmap = await createImageBitmap(await response.blob());
    try {
      const texture = this.device.createTexture({
        label,
        size: [bitmap.width, bitmap.height],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture }, [
        bitmap.width,
        bitmap.height,
      ]);
      return texture;
    } finally {
      bitmap.close();
    }
  }
}
