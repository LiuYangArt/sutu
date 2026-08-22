import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import type { Rect } from '@/utils/strokeBuffer';
import type { LassoTextureVertex } from './lassoTessellation';

const MASK_FORMAT: GPUTextureFormat = 'r8unorm';
const MASK_SAMPLE_COUNT = 4;

const MASK_SHADER = /* wgsl */ `
struct Uniforms { canvasSize: vec2f, padding: vec2f }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;

struct MeshInput { @location(0) position: vec2f }

@vertex fn meshVertex(input: MeshInput) -> @builtin(position) vec4f {
  return vec4f(
    input.position.x / uniforms.canvasSize.x * 2.0 - 1.0,
    1.0 - input.position.y / uniforms.canvasSize.y * 2.0,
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
  private readonly uniformBuffer: GPUBuffer;
  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacity = 0;
  private maskMultisampleTexture: GPUTexture | null = null;
  private maskTexture: GPUTexture | null = null;
  private outputTexture: GPUTexture | null = null;
  private textureWidth = 0;
  private textureHeight = 0;
  private previousBounds: Rect | null = null;
  private active = false;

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
    this.maskMeshPipeline = device.createRenderPipeline({
      label: 'Lasso Texture Clip Mask Mesh Pipeline',
      layout: 'auto',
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
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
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
    maskPass.setBindGroup(
      0,
      this.device.createBindGroup({
        label: 'Lasso Texture Clip Mask Bind Group',
        layout: this.maskMeshPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }],
      })
    );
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

  getPresentableTexture(): GPUTexture | null {
    return this.active ? this.outputTexture : null;
  }

  resetSession(): void {
    this.active = false;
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
