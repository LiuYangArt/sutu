import { GPUContext } from '@/gpu/context';
import { getSkysphereTanHalfFovY } from '@/utils/skysphereCamera';
import type { SkyspherePreviewAngles } from './skysphereProjection';

export const SKYSPHERE_MESH_LONGITUDE_SEGMENTS = 128;
export const SKYSPHERE_MESH_LATITUDE_SEGMENTS = 64;

const VERTEX_STRIDE_FLOATS = 5;
const VERTEX_STRIDE_BYTES = VERTEX_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT;
const UNIFORM_FLOATS = 8;
const UNIFORM_BYTES = UNIFORM_FLOATS * Float32Array.BYTES_PER_ELEMENT;
const FULL_TURN = Math.PI * 2;
const GPU_TEXTURE_USAGE_COPY_DST = 0x02;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
export const SKYSPHERE_SOURCE_TEXTURE_USAGE: GPUTextureUsageFlags =
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_DST |
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT;

interface SourceCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SkysphereMeshData {
  vertices: Float32Array<ArrayBuffer>;
  indices: Uint32Array<ArrayBuffer>;
}

export interface SkysphereMeshPreviewRenderParams {
  source?: HTMLCanvasElement | null;
  sourceTexture?: GPUTexture | null;
  documentWidth: number;
  documentHeight: number;
  angles: SkyspherePreviewAngles;
}

const SKYSPHERE_MESH_SHADER = `
struct Uniforms {
  rotation: vec4<f32>,
  projection: vec4<f32>,
}

struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) uv: vec2<f32>,
}

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var previewSampler: sampler;
@group(0) @binding(2) var previewTexture: texture_2d<f32>;

@vertex
fn vs_main(input: VertexInput) -> VertexOutput {
  let cosYaw = uniforms.rotation.x;
  let sinYaw = uniforms.rotation.y;
  let cosPitch = uniforms.rotation.z;
  let sinPitch = uniforms.rotation.w;
  let tanHalfFovY = uniforms.projection.x;
  let aspect = uniforms.projection.y;

  let yawX = input.position.x * cosYaw - input.position.z * sinYaw;
  let yawZ = input.position.x * sinYaw + input.position.z * cosYaw;
  let viewY = input.position.y * cosPitch + yawZ * sinPitch;
  let viewZ = -input.position.y * sinPitch + yawZ * cosPitch;
  let clipX = yawX / (tanHalfFovY * aspect);
  let clipY = viewY / tanHalfFovY;

  var output: VertexOutput;
  output.position = vec4<f32>(clipX, clipY, viewZ, viewZ);
  output.uv = input.uv;
  return output;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  return textureSample(previewTexture, previewSampler, input.uv);
}
`;

function resolveSourceCrop(
  source: HTMLCanvasElement,
  documentWidth: number,
  documentHeight: number
): SourceCrop {
  const sourceWidth = Math.max(1, source.width);
  const sourceHeight = Math.max(1, source.height);
  const cropWidth = Math.min(Math.max(1, documentWidth), sourceWidth);
  const cropHeight = Math.min(Math.max(1, documentHeight), sourceHeight);
  return {
    x: Math.max(0, Math.floor((sourceWidth - cropWidth) / 2)),
    y: Math.max(0, Math.floor((sourceHeight - cropHeight) / 2)),
    width: cropWidth,
    height: cropHeight,
  };
}

export function createSkysphereMesh(
  longitudeSegments: number = SKYSPHERE_MESH_LONGITUDE_SEGMENTS,
  latitudeSegments: number = SKYSPHERE_MESH_LATITUDE_SEGMENTS
): SkysphereMeshData {
  const safeLongitudeSegments = Math.max(3, Math.floor(longitudeSegments));
  const safeLatitudeSegments = Math.max(2, Math.floor(latitudeSegments));
  const vertexCount = (safeLongitudeSegments + 1) * (safeLatitudeSegments + 1);
  const vertices = new Float32Array(
    new ArrayBuffer(vertexCount * VERTEX_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT)
  );
  const indices = new Uint32Array(
    new ArrayBuffer(
      safeLongitudeSegments * safeLatitudeSegments * 6 * Uint32Array.BYTES_PER_ELEMENT
    )
  );
  let vertexOffset = 0;

  for (let latitude = 0; latitude <= safeLatitudeSegments; latitude += 1) {
    const v = latitude / safeLatitudeSegments;
    const theta = v * Math.PI;
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    for (let longitude = 0; longitude <= safeLongitudeSegments; longitude += 1) {
      const u = longitude / safeLongitudeSegments;
      const phi = (u - 0.5) * FULL_TURN;
      vertices[vertexOffset] = sinTheta * Math.sin(phi);
      vertices[vertexOffset + 1] = cosTheta;
      vertices[vertexOffset + 2] = sinTheta * Math.cos(phi);
      vertices[vertexOffset + 3] = u;
      vertices[vertexOffset + 4] = v;
      vertexOffset += VERTEX_STRIDE_FLOATS;
    }
  }

  let indexOffset = 0;
  const rowStride = safeLongitudeSegments + 1;
  for (let latitude = 0; latitude < safeLatitudeSegments; latitude += 1) {
    for (let longitude = 0; longitude < safeLongitudeSegments; longitude += 1) {
      const topLeft = latitude * rowStride + longitude;
      const topRight = topLeft + 1;
      const bottomLeft = topLeft + rowStride;
      const bottomRight = bottomLeft + 1;
      indices[indexOffset] = topLeft;
      indices[indexOffset + 1] = bottomLeft;
      indices[indexOffset + 2] = topRight;
      indices[indexOffset + 3] = topRight;
      indices[indexOffset + 4] = bottomLeft;
      indices[indexOffset + 5] = bottomRight;
      indexOffset += 6;
    }
  }

  return { vertices, indices };
}

export class SkysphereMeshPreviewRenderer {
  private readonly device: GPUDevice;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: GPUCanvasContext;
  private readonly canvasFormat: GPUTextureFormat;
  private readonly vertexBuffer: GPUBuffer;
  private readonly indexBuffer: GPUBuffer;
  private readonly indexCount: number;
  private readonly uniformBuffer: GPUBuffer;
  private readonly bindGroupLayout: GPUBindGroupLayout;
  private readonly pipeline: GPURenderPipeline;
  private readonly sampler: GPUSampler;
  private sourceTexture: GPUTexture | null = null;
  private sourceTextureView: GPUTextureView | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private externalSourceTexture: GPUTexture | null = null;
  private externalBindGroup: GPUBindGroup | null = null;
  private sourceWidth = 0;
  private sourceHeight = 0;
  private configuredWidth = 0;
  private configuredHeight = 0;
  private disposed = false;

  private constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    const context = canvas.getContext('webgpu');
    if (!context) {
      throw new Error('[SkysphereMeshPreviewRenderer] WebGPU canvas context unavailable');
    }
    this.context = context;
    this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();

    const mesh = createSkysphereMesh();
    this.indexCount = mesh.indices.length;
    this.vertexBuffer = device.createBuffer({
      label: 'Skysphere Preview Vertex Buffer',
      size: mesh.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.vertexBuffer, 0, mesh.vertices);

    this.indexBuffer = device.createBuffer({
      label: 'Skysphere Preview Index Buffer',
      size: mesh.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.indexBuffer, 0, mesh.indices);

    this.uniformBuffer = device.createBuffer({
      label: 'Skysphere Preview Uniform Buffer',
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.sampler = device.createSampler({
      label: 'Skysphere Preview Sampler',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
    });

    this.bindGroupLayout = device.createBindGroupLayout({
      label: 'Skysphere Preview Bind Group Layout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });

    const shaderModule = device.createShaderModule({
      label: 'Skysphere Preview Shader',
      code: SKYSPHERE_MESH_SHADER,
    });

    this.pipeline = device.createRenderPipeline({
      label: 'Skysphere Preview Pipeline',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      vertex: {
        module: shaderModule,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: VERTEX_STRIDE_BYTES,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              {
                shaderLocation: 1,
                offset: 3 * Float32Array.BYTES_PER_ELEMENT,
                format: 'float32x2',
              },
            ],
          },
        ],
      },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.canvasFormat }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
  }

  static async create(canvas: HTMLCanvasElement): Promise<SkysphereMeshPreviewRenderer> {
    const gpuContext = GPUContext.getInstance();
    const supported = await gpuContext.initialize();
    const device = gpuContext.device;
    if (!supported || !device || !navigator.gpu) {
      throw new Error('[SkysphereMeshPreviewRenderer] WebGPU device unavailable');
    }
    return new SkysphereMeshPreviewRenderer(device, canvas);
  }

  render(params: SkysphereMeshPreviewRenderParams): void {
    if (this.disposed) {
      throw new Error('[SkysphereMeshPreviewRenderer] Cannot render after destroy');
    }
    if (params.documentWidth <= 0 || params.documentHeight <= 0) return;

    this.configureCanvas(params.documentWidth, params.documentHeight);
    let activeBindGroup: GPUBindGroup | null = null;

    if (params.sourceTexture) {
      if (this.externalSourceTexture !== params.sourceTexture || !this.externalBindGroup) {
        this.externalSourceTexture = params.sourceTexture;
        this.externalBindGroup = this.device.createBindGroup({
          label: 'Skysphere Preview External Source Bind Group',
          layout: this.bindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: this.uniformBuffer } },
            { binding: 1, resource: this.sampler },
            { binding: 2, resource: params.sourceTexture.createView() },
          ],
        });
      }
      activeBindGroup = this.externalBindGroup;
    } else {
      const source = params.source;
      if (!source || source.width <= 0 || source.height <= 0) return;
      const crop = resolveSourceCrop(source, params.documentWidth, params.documentHeight);
      this.ensureSourceTexture(crop.width, crop.height);
      const sourceTexture = this.sourceTexture;
      if (!sourceTexture || !this.bindGroup) {
        throw new Error('[SkysphereMeshPreviewRenderer] Source texture was not initialized');
      }

      this.device.queue.copyExternalImageToTexture(
        { source, origin: { x: crop.x, y: crop.y } },
        { texture: sourceTexture },
        { width: crop.width, height: crop.height }
      );
      activeBindGroup = this.bindGroup;
    }

    if (!activeBindGroup) {
      throw new Error('[SkysphereMeshPreviewRenderer] Source bind group was not initialized');
    }
    this.writeUniforms(params.angles, params.documentWidth / params.documentHeight);

    const encoder = this.device.createCommandEncoder({ label: 'Skysphere Preview Encoder' });
    const pass = encoder.beginRenderPass({
      label: 'Skysphere Preview Pass',
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: { r: 0.067, g: 0.102, b: 0.133, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, activeBindGroup);
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setIndexBuffer(this.indexBuffer, 'uint32');
    pass.drawIndexed(this.indexCount);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.vertexBuffer.destroy();
    this.indexBuffer.destroy();
    this.uniformBuffer.destroy();
    this.sourceTexture?.destroy();
    this.sourceTexture = null;
    this.sourceTextureView = null;
    this.bindGroup = null;
    this.externalSourceTexture = null;
    this.externalBindGroup = null;
  }

  private configureCanvas(documentWidth: number, documentHeight: number): void {
    const targetWidth = Math.max(1, Math.floor(documentWidth));
    const targetHeight = Math.max(1, Math.floor(documentHeight));
    if (this.canvas.width !== targetWidth) this.canvas.width = targetWidth;
    if (this.canvas.height !== targetHeight) this.canvas.height = targetHeight;
    if (this.configuredWidth === targetWidth && this.configuredHeight === targetHeight) return;

    this.context.configure({
      device: this.device,
      format: this.canvasFormat,
      alphaMode: 'premultiplied',
    });
    this.configuredWidth = targetWidth;
    this.configuredHeight = targetHeight;
  }

  private ensureSourceTexture(width: number, height: number): void {
    if (this.sourceTexture && this.sourceWidth === width && this.sourceHeight === height) return;
    this.sourceTexture?.destroy();
    this.sourceWidth = width;
    this.sourceHeight = height;
    this.sourceTexture = this.device.createTexture({
      label: 'Skysphere Preview Source Texture',
      size: { width, height },
      format: 'rgba8unorm',
      usage: SKYSPHERE_SOURCE_TEXTURE_USAGE,
    });
    this.sourceTextureView = this.sourceTexture.createView();
    this.bindGroup = this.device.createBindGroup({
      label: 'Skysphere Preview Bind Group',
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: this.sourceTextureView },
      ],
    });
  }

  private writeUniforms(angles: SkyspherePreviewAngles, aspect: number): void {
    const tanHalfFovY = getSkysphereTanHalfFovY(angles.fovDegrees);
    const uniforms = new Float32Array(UNIFORM_FLOATS);
    uniforms[0] = Math.cos(angles.yaw);
    uniforms[1] = Math.sin(angles.yaw);
    uniforms[2] = Math.cos(angles.pitch);
    uniforms[3] = Math.sin(angles.pitch);
    uniforms[4] = tanHalfFovY;
    uniforms[5] = Math.max(0.001, aspect);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, uniforms);
  }
}
