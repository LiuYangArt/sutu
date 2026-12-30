import type { FanBrushRenderSettings, FanBrushVertex } from './fanBrushGeometry';
import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import type { Rect } from '@/utils/strokeBuffer';
import {
  SPARSE_SCRATCH_TILE_SIZE,
  type SparseScratchPlane,
} from '@/gpu/resources/SparseScratchPool';
import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import {
  computeFanBrushSamplingParameters,
  FAN_BRUSH_BRISTLE_MIN_ALPHA,
  FAN_BRUSH_SMEAR,
} from './fanBrushSampling';

const FAN_UNIFORM_BYTES = 96;
const INITIAL_FAN_UNIFORM_SLOTS = 64;

const SHADER = /* wgsl */ `
struct Uniforms {
  canvasOpacityDensity: vec4f,
  distortionJitterWidthEdge: vec4f,
  noiseSeedScale: vec4f,
  colorScaleY: vec4f,
  centerV: vec4f,
  tileOrigin: vec4f,
}
struct VertexInput { @location(0) position: vec2f, @location(1) uv: vec2f, @location(2) pressure: f32, @location(3) stableIndex: f32 }
struct VertexOutput { @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) pressure: f32, @location(2) progress: f32 }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var bristleTexture: texture_2d<f32>;
@group(0) @binding(2) var bristleSampler: sampler;
@group(0) @binding(3) var noiseTexture: texture_2d<f32>;
@group(0) @binding(4) var noiseSampler: sampler;

fn vibrantColorDelta(noise01: vec3f) -> vec3f {
  let delta = noise01 - vec3f(0.5);
  let luminance = dot(delta, vec3f(0.2125, 0.7154, 0.0721));
  return mix(vec3f(luminance), delta, uniforms.centerV.y);
}

@vertex fn vs_main(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  let canvasSize = uniforms.canvasOpacityDensity.xy;
  let tileOrigin = uniforms.tileOrigin.xy;
  let clip = vec2f(
    (input.position.x - tileOrigin.x) / canvasSize.x * 2.0 - 1.0,
    1.0 - (input.position.y - tileOrigin.y) / canvasSize.y * 2.0
  );
  output.position = vec4f(clip, 0.0, 1.0);
  output.uv = input.uv;
  output.pressure = input.pressure;
  output.progress = input.stableIndex;
  return output;
}

@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4f {
  let strokeOffset = vec2f(fract(uniforms.noiseSeedScale.y * 0.017), fract(uniforms.noiseSeedScale.y * 0.031));
  let pressureFrequency = mix(0.72, 1.0, clamp(input.pressure, 0.0, 1.0));
  let noiseUv = input.uv * vec2f(4.5, max(0.15, uniforms.noiseSeedScale.x * 0.08 * pressureFrequency)) + strokeOffset;
  let noise = textureSample(noiseTexture, noiseSampler, noiseUv);
  let directionNoise = noise.rg - vec2f(0.5);
  let displacement = directionNoise * uniforms.distortionJitterWidthEdge.x * 2.0;
  let strandDrag = directionNoise * uniforms.centerV.z * (1.0 - input.uv.x);
  let textureUv = (input.uv - vec2f(0.5)) / vec2f(uniforms.noiseSeedScale.z, uniforms.colorScaleY.w) + vec2f(0.5, uniforms.centerV.x);
  let sampleUv = textureUv + displacement + strandDrag;
  let inset = vec2f(0.5) / vec2f(textureDimensions(bristleTexture));
  let inBounds = f32(all(sampleUv >= inset) && all(sampleUv <= vec2f(1.0) - inset));
  let bristle = textureSample(bristleTexture, bristleSampler, clamp(sampleUv, inset, vec2f(1.0) - inset));
  var mask = bristle.a * inBounds;
  let densityThreshold = mix(0.72, uniforms.centerV.w, clamp(uniforms.canvasOpacityDensity.w / 100.0, 0.0, 1.0));
  mask = smoothstep(densityThreshold - 0.08, densityThreshold + 0.08, mask);
  let edge = pow(clamp(1.0 - input.uv.x * 0.22, 0.0, 1.0), max(0.15, uniforms.distortionJitterWidthEdge.w));
  let radialProgress = 1.0 - input.uv.y;
  let cursorFade = 1.0 - smoothstep(0.08, 1.0, radialProgress);
  let textureFade = mix(1.0, cursorFade, uniforms.noiseSeedScale.w);
  let jitterAmount = uniforms.distortionJitterWidthEdge.y;
  let textureTint = mix(vec3f(1.0), bristle.rgb, jitterAmount);
  let baseColor = uniforms.colorScaleY.xyz * textureTint;
  let pathDecay = mix(1.0, 1.0 - input.uv.x, 0.2);
  let color = clamp(baseColor + vibrantColorDelta(noise.rgb) * jitterAmount * 6.0 * pathDecay, vec3f(0.0), vec3f(1.0));
  return vec4f(color, mask * edge * textureFade * uniforms.canvasOpacityDensity.z);
}`;

function hexToRgb(color: string): [number, number, number] {
  const value = Number.parseInt(color.replace('#', ''), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

interface TexturePair {
  bristle: GPUTexture;
  noise: GPUTexture;
  bindGroup: GPUBindGroup;
}

export class FanBrushPipeline {
  private readonly pipeline: GPURenderPipeline;
  private readonly bindGroupLayout: GPUBindGroupLayout | null;
  private readonly usesDynamicUniformOffset: boolean;
  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacity = 0;
  private uniformBuffer: GPUBuffer;
  private readonly uniformStride: number;
  private uniformSlots = INITIAL_FAN_UNIFORM_SLOTS;
  private readonly bristleSampler: GPUSampler;
  private readonly noiseSampler: GPUSampler;
  private readonly textures = new Map<string, TexturePair>();
  private readonly pendingTextures = new Map<string, Promise<TexturePair>>();

  constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat
  ) {
    const module = device.createShaderModule({ label: 'Fan Brush Shader', code: SHADER });
    const alignment = device.limits?.minUniformBufferOffsetAlignment ?? 256;
    this.uniformStride = Math.ceil(FAN_UNIFORM_BYTES / alignment) * alignment;
    this.usesDynamicUniformOffset =
      typeof device.createBindGroupLayout === 'function' &&
      typeof device.createPipelineLayout === 'function' &&
      typeof GPUShaderStage !== 'undefined';

    if (this.usesDynamicUniformOffset) {
      this.bindGroupLayout = device.createBindGroupLayout({
        label: 'Fan Brush Bind Group Layout',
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
      label: 'Fan Brush Pipeline',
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
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.uniformBuffer = device.createBuffer({
      label: 'Fan Brush Uniforms',
      size: this.usesDynamicUniformOffset
        ? this.uniformStride * this.uniformSlots
        : FAN_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.bristleSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.noiseSampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'mirror-repeat',
      addressModeV: 'mirror-repeat',
    });
  }

  private createTexturePairBindGroup(bristle: GPUTexture, noise: GPUTexture): GPUBindGroup {
    const layout = this.bindGroupLayout ?? this.pipeline.getBindGroupLayout(0);
    return this.device.createBindGroup({
      layout,
      entries: [
        {
          binding: 0,
          resource: this.usesDynamicUniformOffset
            ? { buffer: this.uniformBuffer, offset: 0, size: FAN_UNIFORM_BYTES }
            : { buffer: this.uniformBuffer },
        },
        { binding: 1, resource: bristle.createView() },
        { binding: 2, resource: this.bristleSampler },
        { binding: 3, resource: noise.createView() },
        { binding: 4, resource: this.noiseSampler },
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
      label: 'Fan Brush Uniforms',
      size: this.uniformStride * this.uniformSlots,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    deferGpuResourceDestroy(this.device, prev);
    for (const pair of this.textures.values()) {
      pair.bindGroup = this.createTexturePairBindGroup(pair.bristle, pair.noise);
    }
  }

  async prewarm(texture: FanBrushTextureDefinition): Promise<void> {
    await this.loadTexturePair(texture);
  }

  private loadTexturePair(definition: FanBrushTextureDefinition): Promise<TexturePair> {
    const cached = this.textures.get(definition.id);
    if (cached) return Promise.resolve(cached);
    const pending = this.pendingTextures.get(definition.id);
    if (pending) return pending;
    const request = Promise.all([
      this.loadTexture(definition.bristleUrl, `${definition.id} Bristles`),
      this.loadTexture(definition.noiseUrl, `${definition.id} Noise`),
    ]).then(([bristle, noise]) => {
      const pair = {
        bristle,
        noise,
        bindGroup: this.createTexturePairBindGroup(bristle, noise),
      };
      this.textures.set(definition.id, pair);
      this.pendingTextures.delete(definition.id);
      return pair;
    });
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

  private packUniformFloats(
    target: Float32Array,
    floatOffset: number,
    settings: FanBrushRenderSettings,
    windowWidth: number,
    windowHeight: number,
    originX: number,
    originY: number
  ): void {
    const [r, g, b] = hexToRgb(settings.color);
    const sampling = computeFanBrushSamplingParameters({
      distortion: settings.distortion,
      colorJitter: settings.colorJitter,
      saturation: settings.saturation,
      textureScaleX: settings.texture.scaleX,
      textureScaleY: settings.texture.scaleY,
    });
    target.set(
      [
        windowWidth,
        windowHeight,
        settings.opacity,
        settings.bristleDensity,
        sampling.distortion,
        sampling.colorJitter,
        settings.bristleWidth,
        settings.edgeFade,
        settings.noiseFrequency,
        settings.seedOffset + settings.strokeSeed,
        sampling.textureScaleX,
        settings.texture.cursorFadeStrength,
        r,
        g,
        b,
        sampling.textureScaleY,
        settings.texture.centerV,
        sampling.vibrancy,
        FAN_BRUSH_SMEAR,
        FAN_BRUSH_BRISTLE_MIN_ALPHA,
        originX,
        originY,
        0,
        0,
      ],
      floatOffset
    );
  }

  private uploadVertices(vertices: readonly FanBrushVertex[]): void {
    const data = new Float32Array(vertices.length * 6);
    vertices.forEach((vertex, index) =>
      data.set(
        [vertex.x, vertex.y, vertex.u, vertex.v, vertex.pressure, vertex.stableIndex],
        index * 6
      )
    );
    if (!this.vertexBuffer || data.byteLength > this.vertexCapacity) {
      this.vertexBuffer?.destroy();
      this.vertexCapacity = Math.max(data.byteLength, 1024);
      this.vertexBuffer = this.device.createBuffer({
        label: 'Fan Brush Vertices',
        size: this.vertexCapacity,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    this.device.queue.writeBuffer(this.vertexBuffer, 0, data);
  }

  renderToSparsePlane(
    plane: SparseScratchPlane,
    vertices: readonly FanBrushVertex[],
    settings: FanBrushRenderSettings,
    dirtyRect: Rect,
    logicalWidth: number,
    logicalHeight: number,
    renderScale: number = 1.0
  ): void {
    if (vertices.length === 0) return;
    const pair = this.textures.get(settings.texture.id);
    if (!pair) throw new Error(`Fan brush texture is not ready: ${settings.texture.id}`);

    plane.releaseAll();
    const scale = renderScale > 0 && Number.isFinite(renderScale) ? renderScale : 1.0;
    const tileSize = plane.tileSize || SPARSE_SCRATCH_TILE_SIZE;
    const texW = Math.max(1, Math.floor(logicalWidth * scale));
    const texH = Math.max(1, Math.floor(logicalHeight * scale));
    const minTexX = Math.max(0, Math.floor(dirtyRect.left * scale));
    const minTexY = Math.max(0, Math.floor(dirtyRect.top * scale));
    const maxTexX = Math.min(texW, Math.ceil(dirtyRect.right * scale));
    const maxTexY = Math.min(texH, Math.ceil(dirtyRect.bottom * scale));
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

    this.uploadVertices(vertices);
    this.ensureUniformSlotCapacity(tileCoords.length);

    const logicalWindowSize = tileSize / scale;
    const strideFloats = this.uniformStride / 4;
    const uniformStaging = new Float32Array(tileCoords.length * strideFloats);
    for (let i = 0; i < tileCoords.length; i += 1) {
      const { sx, sy } = tileCoords[i]!;
      this.packUniformFloats(
        uniformStaging,
        i * strideFloats,
        settings,
        logicalWindowSize,
        logicalWindowSize,
        (sx * tileSize) / scale,
        (sy * tileSize) / scale
      );
    }
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniformStaging);

    const encoder = this.device.createCommandEncoder({ label: 'Fan Brush Sparse Encoder' });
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
    vertices: readonly FanBrushVertex[],
    settings: FanBrushRenderSettings,
    width: number,
    height: number,
    clearTargets: readonly GPUTexture[] = [target],
    viewportWidth?: number,
    viewportHeight?: number
  ): void {
    if (vertices.length === 0) return;
    const pair = this.textures.get(settings.texture.id);
    if (!pair) throw new Error(`Fan brush texture is not ready: ${settings.texture.id}`);
    this.uploadVertices(vertices);
    const uniformFloats = new Float32Array(FAN_UNIFORM_BYTES / 4);
    this.packUniformFloats(uniformFloats, 0, settings, width, height, 0, 0);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniformFloats);
    const encoder = this.device.createCommandEncoder({ label: 'Fan Brush Encoder' });
    for (const clearTarget of clearTargets) {
      const clearPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: clearTarget.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      clearPass.end();
    }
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
      pair.bristle.destroy();
      pair.noise.destroy();
    }
    this.textures.clear();
    this.pendingTextures.clear();
  }
}
