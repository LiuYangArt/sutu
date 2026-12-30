import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import {
  SPARSE_SCRATCH_TILE_SIZE,
  type SparseScratchPlane,
} from '@/gpu/resources/SparseScratchPool';
import type { Rect } from '@/utils/strokeBuffer';
import type { LassoTextureVertex } from './lassoTessellation';

const MASK_FORMAT: GPUTextureFormat = 'r8unorm';
const MASK_SAMPLE_COUNT = 4;
const CLIP_MASK_UNIFORM_BYTES = 16;
const INITIAL_CLIP_UNIFORM_SLOTS = 64;

const MASK_SHADER = /* wgsl */ `
struct Uniforms { canvasSize: vec2f, tileOrigin: vec2f }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;

struct MeshInput { @location(0) position: vec2f }

@vertex fn meshVertex(input: MeshInput) -> @builtin(position) vec4f {
  return vec4f(
    (input.position.x - uniforms.tileOrigin.x) / uniforms.canvasSize.x * 2.0 - 1.0,
    1.0 - (input.position.y - uniforms.tileOrigin.y) / uniforms.canvasSize.y * 2.0,
    0.0,
    1.0
  );
}

@fragment fn writeMask() -> @location(0) f32 {
  return 1.0;
}

@vertex fn fullscreenVertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(positions[index], 0.0, 1.0);
}

@fragment fn clearMask() -> @location(0) f32 {
  return 0.0;
}
`;

const CLIP_SHADER = /* wgsl */ `
@group(0) @binding(0) var sourceTexture: texture_2d<f32>;
@group(0) @binding(1) var maskTexture: texture_2d<f32>;

@vertex fn fullscreenVertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(positions[index], 0.0, 1.0);
}

@fragment fn clipTexture(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dimensions = textureDimensions(sourceTexture);
  let coordinate = clamp(vec2i(position.xy), vec2i(0), vec2i(dimensions) - vec2i(1));
  let coverage = textureLoad(maskTexture, coordinate, 0).r;
  return textureLoad(sourceTexture, coordinate, 0) * coverage;
}
`;

function unionRect(previous: Rect | null, current: Rect): Rect {
  if (!previous) return current;
  return {
    left: Math.min(previous.left, current.left),
    top: Math.min(previous.top, current.top),
    right: Math.max(previous.right, current.right),
    bottom: Math.max(previous.bottom, current.bottom),
  };
}

export class LassoTextureClipPipeline {
  private readonly maskMeshPipeline: GPURenderPipeline;
  private readonly maskClearPipeline: GPURenderPipeline;
  private readonly clipPipeline: GPURenderPipeline;
  private readonly maskBindGroupLayout: GPUBindGroupLayout | null;
  private readonly usesDynamicUniformOffset: boolean;
  private uniformBuffer: GPUBuffer;
  private readonly uniformStride: number;
  private uniformSlots = INITIAL_CLIP_UNIFORM_SLOTS;
  private maskBindGroup: GPUBindGroup | null = null;
  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacity = 0;

  // Legacy full-canvas path resources (allocated only if legacy render() is called directly)
  private maskMultisampleTexture: GPUTexture | null = null;
  private maskTexture: GPUTexture | null = null;
  private outputTexture: GPUTexture | null = null;
  private textureWidth = 0;
  private textureHeight = 0;

  // Sparse 512x512 shared temporary mask resources (1.25 MiB total for any canvas size)
  private sparseMaskMsaaTexture: GPUTexture | null = null;
  private sparseMaskMsaaView: GPUTextureView | null = null;
  private sparseMaskResolvedTexture: GPUTexture | null = null;
  private sparseMaskResolvedView: GPUTextureView | null = null;
  private sparseTileSize = 0;

  private previousBounds: Rect | null = null;
  private active = false;
  private sparseActive = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly outputFormat: GPUTextureFormat
  ) {
    const maskModule = device.createShaderModule({
      label: 'Lasso Texture Clip Mask Shader',
      code: MASK_SHADER,
    });
    const clipModule = device.createShaderModule({
      label: 'Lasso Texture Clip Composite Shader',
      code: CLIP_SHADER,
    });
    const alignment = device.limits?.minUniformBufferOffsetAlignment ?? 256;
    this.uniformStride = Math.ceil(CLIP_MASK_UNIFORM_BYTES / alignment) * alignment;
    this.usesDynamicUniformOffset =
      typeof device.createBindGroupLayout === 'function' &&
      typeof device.createPipelineLayout === 'function' &&
      typeof GPUShaderStage !== 'undefined';

    if (this.usesDynamicUniformOffset) {
      this.maskBindGroupLayout = device.createBindGroupLayout({
        label: 'Lasso Texture Clip Mask Bind Group Layout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.VERTEX,
            buffer: { type: 'uniform', hasDynamicOffset: true },
          },
        ],
      });
    } else {
      this.maskBindGroupLayout = null;
    }

    this.maskMeshPipeline = device.createRenderPipeline({
      label: 'Lasso Texture Clip Mask Mesh Pipeline',
      layout: this.maskBindGroupLayout
        ? device.createPipelineLayout({ bindGroupLayouts: [this.maskBindGroupLayout] })
        : 'auto',
      vertex: {
        module: maskModule,
        entryPoint: 'meshVertex',
        buffers: [
          {
            arrayStride: 8,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
          },
        ],
      },
      fragment: { module: maskModule, entryPoint: 'writeMask', targets: [{ format: MASK_FORMAT }] },
      primitive: { topology: 'triangle-list' },
      multisample: { count: MASK_SAMPLE_COUNT },
    });
    this.maskClearPipeline = device.createRenderPipeline({
      label: 'Lasso Texture Clip Mask Clear Pipeline',
      layout: 'auto',
      vertex: { module: maskModule, entryPoint: 'fullscreenVertex' },
      fragment: { module: maskModule, entryPoint: 'clearMask', targets: [{ format: MASK_FORMAT }] },
      primitive: { topology: 'triangle-list' },
      multisample: { count: MASK_SAMPLE_COUNT },
    });
    this.clipPipeline = device.createRenderPipeline({
      label: 'Lasso Texture Clip Composite Pipeline',
      layout: 'auto',
      vertex: { module: clipModule, entryPoint: 'fullscreenVertex' },
      fragment: {
        module: clipModule,
        entryPoint: 'clipTexture',
        targets: [{ format: outputFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.uniformBuffer = device.createBuffer({
      label: 'Lasso Texture Clip Uniforms',
      size: this.usesDynamicUniformOffset
        ? this.uniformStride * this.uniformSlots
        : CLIP_MASK_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    if (!this.usesDynamicUniformOffset || requiredSlots <= this.uniformSlots) return;
    let nextSlots = this.uniformSlots;
    while (nextSlots < requiredSlots) nextSlots *= 2;
    const prev = this.uniformBuffer;
    this.uniformSlots = nextSlots;
    this.uniformBuffer = this.device.createBuffer({
      label: 'Lasso Texture Clip Uniforms',
      size: this.uniformStride * this.uniformSlots,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.maskBindGroup = null;
    deferGpuResourceDestroy(this.device, prev);
  }

  private getMaskBindGroup(): GPUBindGroup {
    if (!this.maskBindGroup) {
      const layout = this.maskBindGroupLayout ?? this.maskMeshPipeline.getBindGroupLayout(0);
      this.maskBindGroup = this.device.createBindGroup({
        label: 'Lasso Texture Clip Mask Bind Group',
        layout,
        entries: [
          {
            binding: 0,
            resource: this.usesDynamicUniformOffset
              ? { buffer: this.uniformBuffer, offset: 0, size: CLIP_MASK_UNIFORM_BYTES }
              : { buffer: this.uniformBuffer },
          },
        ],
      });
    }
    return this.maskBindGroup;
  }

  private ensureSparseMaskResources(tileSize: number): void {
    if (
      this.sparseMaskMsaaTexture &&
      this.sparseMaskResolvedTexture &&
      this.sparseTileSize === tileSize
    ) {
      return;
    }
    deferGpuResourceDestroy(
      this.device,
      this.sparseMaskMsaaTexture,
      this.sparseMaskResolvedTexture
    );
    this.sparseTileSize = tileSize;
    this.sparseMaskMsaaTexture = this.device.createTexture({
      label: 'Lasso Texture Clip Sparse MSAA Mask 512',
      size: [tileSize, tileSize],
      format: MASK_FORMAT,
      sampleCount: MASK_SAMPLE_COUNT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.sparseMaskMsaaView = this.sparseMaskMsaaTexture.createView();
    this.sparseMaskResolvedTexture = this.device.createTexture({
      label: 'Lasso Texture Clip Sparse Mask 512',
      size: [tileSize, tileSize],
      format: MASK_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.sparseMaskResolvedView = this.sparseMaskResolvedTexture.createView();
  }

  renderSparse(
    sourcePlane: SparseScratchPlane,
    outputPlane: SparseScratchPlane,
    vertices: readonly LassoTextureVertex[],
    bounds: Rect,
    logicalWidth: number,
    logicalHeight: number,
    renderScale: number
  ): Rect {
    const updateBounds = unionRect(this.previousBounds, bounds);
    outputPlane.releaseAll();

    const scale = renderScale > 0 && Number.isFinite(renderScale) ? renderScale : 1.0;
    const tileSize = sourcePlane.tileSize || SPARSE_SCRATCH_TILE_SIZE;
    this.ensureSparseMaskResources(tileSize);
    if (!this.sparseMaskMsaaView || !this.sparseMaskResolvedView) {
      throw new Error('Lasso Texture sparse clip mask resources unavailable');
    }

    const texW = Math.max(1, Math.floor(logicalWidth * scale));
    const texH = Math.max(1, Math.floor(logicalHeight * scale));
    const minTexX = Math.max(0, Math.floor(bounds.left * scale));
    const minTexY = Math.max(0, Math.floor(bounds.top * scale));
    const maxTexX = Math.min(texW, Math.ceil(bounds.right * scale));
    const maxTexY = Math.min(texH, Math.ceil(bounds.bottom * scale));
    if (maxTexX <= minTexX || maxTexY <= minTexY || vertices.length === 0) {
      this.previousBounds = bounds;
      this.sparseActive = true;
      return updateBounds;
    }

    const sx0 = Math.floor(minTexX / tileSize);
    const sy0 = Math.floor(minTexY / tileSize);
    const sx1 = Math.floor((maxTexX - 1) / tileSize);
    const sy1 = Math.floor((maxTexY - 1) / tileSize);
    const activeTiles: Array<{ sx: number; sy: number; sourceView: GPUTextureView }> = [];
    for (let sy = sy0; sy <= sy1; sy += 1) {
      for (let sx = sx0; sx <= sx1; sx += 1) {
        const srcTile = sourcePlane.getTile(sx, sy);
        if (srcTile) {
          activeTiles.push({ sx, sy, sourceView: srcTile.view });
        }
      }
    }

    if (activeTiles.length === 0) {
      this.previousBounds = bounds;
      this.sparseActive = true;
      return updateBounds;
    }

    const vertexData = new Float32Array(vertices.length * 2);
    vertices.forEach((vertex, index) => vertexData.set([vertex.x, vertex.y], index * 2));
    this.ensureVertexCapacity(vertexData.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, vertexData);

    this.ensureUniformSlotCapacity(activeTiles.length);
    const logicalWindowSize = tileSize / scale;
    const strideFloats = this.uniformStride / 4;
    const uniformStaging = new Float32Array(activeTiles.length * strideFloats);
    for (let i = 0; i < activeTiles.length; i += 1) {
      const { sx, sy } = activeTiles[i]!;
      uniformStaging.set(
        [logicalWindowSize, logicalWindowSize, (sx * tileSize) / scale, (sy * tileSize) / scale],
        i * strideFloats
      );
    }
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniformStaging);

    const maskBindGroup = this.getMaskBindGroup();
    const encoder = this.device.createCommandEncoder({
      label: 'Lasso Texture Clip Sparse Encoder',
    });
    for (let i = 0; i < activeTiles.length; i += 1) {
      const { sx, sy, sourceView } = activeTiles[i]!;
      const maskPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.sparseMaskMsaaView,
            resolveTarget: this.sparseMaskResolvedView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      maskPass.setPipeline(this.maskMeshPipeline);
      if (this.usesDynamicUniformOffset) {
        maskPass.setBindGroup(0, maskBindGroup, [i * this.uniformStride]);
      } else {
        maskPass.setBindGroup(0, maskBindGroup);
      }
      maskPass.setVertexBuffer(0, this.vertexBuffer!);
      maskPass.draw(vertices.length);
      maskPass.end();

      const outputTile = outputPlane.getOrAllocateTile(sx, sy, encoder);
      const clipPass = encoder.beginRenderPass({
        colorAttachments: [{ view: outputTile.view, loadOp: 'load', storeOp: 'store' }],
      });
      clipPass.setPipeline(this.clipPipeline);
      clipPass.setBindGroup(
        0,
        this.device.createBindGroup({
          label: 'Lasso Texture Clip Sparse Composite Bind Group',
          layout: this.clipPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: sourceView },
            { binding: 1, resource: this.sparseMaskResolvedView },
          ],
        })
      );
      clipPass.draw(3);
      clipPass.end();
    }
    this.device.queue.submit([encoder.finish()]);

    this.previousBounds = bounds;
    this.sparseActive = true;
    return updateBounds;
  }

  render(
    source: GPUTexture,
    vertices: readonly LassoTextureVertex[],
    bounds: Rect,
    logicalWidth: number,
    logicalHeight: number,
    textureWidth: number,
    textureHeight: number
  ): Rect {
    const resourcesRecreated = this.ensureResources(textureWidth, textureHeight);
    if (!this.maskMultisampleTexture || !this.maskTexture || !this.outputTexture) {
      throw new Error('Lasso Texture clip resources are unavailable');
    }
    if (!this.active || resourcesRecreated) this.clearResources();

    const updateBounds = unionRect(this.previousBounds, bounds);
    const scaleX = textureWidth / logicalWidth;
    const scaleY = textureHeight / logicalHeight;
    const scissorX = Math.max(0, Math.floor(updateBounds.left * scaleX));
    const scissorY = Math.max(0, Math.floor(updateBounds.top * scaleY));
    const scissorRight = Math.min(textureWidth, Math.ceil(updateBounds.right * scaleX));
    const scissorBottom = Math.min(textureHeight, Math.ceil(updateBounds.bottom * scaleY));
    const scissorWidth = Math.max(1, scissorRight - scissorX);
    const scissorHeight = Math.max(1, scissorBottom - scissorY);

    const vertexData = new Float32Array(vertices.length * 2);
    vertices.forEach((vertex, index) => vertexData.set([vertex.x, vertex.y], index * 2));
    this.ensureVertexCapacity(vertexData.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, vertexData);
    this.device.queue.writeBuffer(
      this.uniformBuffer,
      0,
      new Float32Array([logicalWidth, logicalHeight, 0, 0])
    );

    const encoder = this.device.createCommandEncoder({ label: 'Lasso Texture Clip Encoder' });
    const maskPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.maskMultisampleTexture.createView(),
          resolveTarget: this.maskTexture.createView(),
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
    });
    maskPass.setScissorRect(scissorX, scissorY, scissorWidth, scissorHeight);
    maskPass.setPipeline(this.maskClearPipeline);
    maskPass.draw(3);
    maskPass.setPipeline(this.maskMeshPipeline);
    if (this.usesDynamicUniformOffset) {
      maskPass.setBindGroup(0, this.getMaskBindGroup(), [0]);
    } else {
      maskPass.setBindGroup(0, this.getMaskBindGroup());
    }
    maskPass.setVertexBuffer(0, this.vertexBuffer!);
    maskPass.draw(vertices.length);
    maskPass.end();

    const clipPass = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.outputTexture.createView(), loadOp: 'load', storeOp: 'store' },
      ],
    });
    clipPass.setScissorRect(scissorX, scissorY, scissorWidth, scissorHeight);
    clipPass.setPipeline(this.clipPipeline);
    clipPass.setBindGroup(
      0,
      this.device.createBindGroup({
        label: 'Lasso Texture Clip Composite Bind Group',
        layout: this.clipPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: this.maskTexture.createView() },
        ],
      })
    );
    clipPass.draw(3);
    clipPass.end();
    this.device.queue.submit([encoder.finish()]);

    this.previousBounds = bounds;
    this.active = true;
    return updateBounds;
  }

  isSparseActive(): boolean {
    return this.sparseActive;
  }

  getPresentableTexture(): GPUTexture | null {
    return this.active ? this.outputTexture : null;
  }

  resetSession(): void {
    this.active = false;
    this.sparseActive = false;
    this.previousBounds = null;
  }

  resize(): void {
    this.resetSession();
    this.releaseTextures();
  }

  destroy(): void {
    this.vertexBuffer?.destroy();
    this.uniformBuffer.destroy();
    this.releaseTextures();
    deferGpuResourceDestroy(
      this.device,
      this.sparseMaskMsaaTexture,
      this.sparseMaskResolvedTexture
    );
    this.sparseMaskMsaaTexture = null;
    this.sparseMaskMsaaView = null;
    this.sparseMaskResolvedTexture = null;
    this.sparseMaskResolvedView = null;
  }

  private ensureResources(width: number, height: number): boolean {
    if (
      this.maskMultisampleTexture &&
      this.maskTexture &&
      this.outputTexture &&
      this.textureWidth === width &&
      this.textureHeight === height
    ) {
      return false;
    }
    this.releaseTextures();
    this.textureWidth = width;
    this.textureHeight = height;
    this.maskMultisampleTexture = this.device.createTexture({
      label: 'Lasso Texture Clip Multisample Mask',
      size: [width, height],
      format: MASK_FORMAT,
      sampleCount: MASK_SAMPLE_COUNT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.maskTexture = this.device.createTexture({
      label: 'Lasso Texture Clip Mask',
      size: [width, height],
      format: MASK_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.outputTexture = this.device.createTexture({
      label: 'Lasso Texture Clipped Output',
      size: [width, height],
      format: this.outputFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    return true;
  }

  private clearResources(): void {
    if (!this.maskMultisampleTexture || !this.maskTexture || !this.outputTexture) return;
    const encoder = this.device.createCommandEncoder({ label: 'Lasso Texture Clip Clear Encoder' });
    const maskPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.maskMultisampleTexture.createView(),
          resolveTarget: this.maskTexture.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    maskPass.end();
    const outputPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.outputTexture.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    outputPass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  private ensureVertexCapacity(bytes: number): void {
    if (this.vertexBuffer && bytes <= this.vertexCapacity) return;
    this.vertexBuffer?.destroy();
    this.vertexCapacity = Math.max(1024, bytes, this.vertexCapacity * 2);
    this.vertexBuffer = this.device.createBuffer({
      label: 'Lasso Texture Clip Vertices',
      size: this.vertexCapacity,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
  }

  private releaseTextures(): void {
    deferGpuResourceDestroy(
      this.device,
      this.maskMultisampleTexture,
      this.maskTexture,
      this.outputTexture
    );
    this.maskMultisampleTexture = null;
    this.maskTexture = null;
    this.outputTexture = null;
    this.textureWidth = 0;
    this.textureHeight = 0;
  }
}
