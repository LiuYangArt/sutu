/**
 * ComputeDualTextureMaskPipeline - GPU compute pipeline for secondary texture mask accumulation
 *
 * Symmetrically upgraded with Phase 5.1:
 * - CPU-precomputed 64B TextureDabData (no per-pixel trig or divisions)
 * - Hardware mipmapped textureSampleLevel with anti-anisotropic LOD protection
 */

import type { TextureDabInstanceData, BoundingBox } from '../types';
import computeShaderCode from '../shaders/computeDualTextureMask.wgsl?raw';
import computeSkysphereShaderCode from '../shaders/computeDualTextureMaskSkysphere.wgsl?raw';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import {
  computeSkysphereProjectiveTextureBoundingBox,
  normalizeSkysphereProjectionContext,
  SKYSPHERE_PROJECTION_UNIFORM_BYTES,
  writeSkysphereProjectionUniformData,
} from '../skysphereProjectiveBounds';
import {
  alignTo,
  COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
  COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
  createDefaultBrushLinearSampler,
  encodeCopySparseWorkTileBack,
  ensureComputeUniformBufferSlots,
  shouldLogBrushUploadDebug,
  type SparseTileComputeDispatchItem,
} from './computeBrushUniforms';
import { buildComputeDispatchChunks } from './computeDabTileBinning';
import {
  computeTextureDabsPreciseBbox,
  packTextureDabDataInto,
  TEXTURE_DAB_DATA_SIZE,
} from './textureDabPacker';

const UNIFORM_BUFFER_SIZE = 48;

export class ComputeDualTextureMaskPipeline {
  private device: GPUDevice;
  private pipeline!: GPUComputePipeline;
  private projectivePipeline: GPUComputePipeline | null = null;
  private bindGroupLayout!: GPUBindGroupLayout;
  private projectiveBindGroupLayout: GPUBindGroupLayout | null = null;
  private uniformBuffer: GPUBuffer;
  private dabBuffer: GPUBuffer;
  private projectionUniformBuffer: GPUBuffer;
  private projectionUniformScratch: ArrayBuffer;
  private projectionUniformScratchView: DataView;
  private brushSampler: GPUSampler;
  private uniformStride: number;
  private uniformSlots: number = COMPUTE_BRUSH_MAX_TILES_PER_BATCH;
  private dabStride: number;

  private uniformScratch: ArrayBuffer;
  private uniformScratchView: DataView;
  private dabScratch: ArrayBuffer;
  private dabScratchView: Float32Array;

  private cachedBindGroups: Map<string, GPUBindGroup> = new Map();

  private canvasWidth: number = 0;
  private canvasHeight: number = 0;

  constructor(device: GPUDevice) {
    this.device = device;

    this.uniformStride = alignTo(
      UNIFORM_BUFFER_SIZE,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.uniformBuffer = device.createBuffer({
      label: 'Compute Dual Texture Mask Uniforms',
      size: this.uniformStride * COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformScratch = new ArrayBuffer(this.uniformStride * COMPUTE_BRUSH_MAX_TILES_PER_BATCH);
    this.uniformScratchView = new DataView(this.uniformScratch);

    this.dabStride = alignTo(
      COMPUTE_BRUSH_MAX_DABS_PER_BATCH * TEXTURE_DAB_DATA_SIZE,
      device.limits.minStorageBufferOffsetAlignment
    );
    this.dabBuffer = device.createBuffer({
      label: 'Compute Dual Texture Mask Dabs',
      size: this.dabStride,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.dabScratch = new ArrayBuffer(this.dabStride);
    this.dabScratchView = new Float32Array(this.dabScratch);

    this.projectionUniformBuffer = device.createBuffer({
      label: 'Compute Dual Texture Mask Skysphere Projection Uniforms',
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.projectionUniformScratch = new ArrayBuffer(SKYSPHERE_PROJECTION_UNIFORM_BYTES);
    this.projectionUniformScratchView = new DataView(this.projectionUniformScratch);

    this.brushSampler = createDefaultBrushLinearSampler(
      device,
      'Compute Dual Texture Mask Brush Sampler'
    );

    this.initPipeline();
  }

  private initPipeline(): void {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: 'Compute Dual Texture Mask Bind Group Layout',
      entries: [
        ...this.bindGroupLayoutEntries(),
        { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      ],
    });

    this.pipeline = this.device.createComputePipeline({
      label: 'Compute Dual Texture Mask Pipeline',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      compute: {
        module: this.device.createShaderModule({
          label: 'Compute Dual Texture Mask Shader',
          code: computeShaderCode,
        }),
        entryPoint: 'main',
      },
    });
  }

  private bindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
    return [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'read-only-storage', hasDynamicOffset: true },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'unfilterable-float' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float' },
      },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    ];
  }

  private getOrCreateProjectiveBindGroupLayout(): GPUBindGroupLayout {
    if (!this.projectiveBindGroupLayout) {
      this.projectiveBindGroupLayout = this.device.createBindGroupLayout({
        label: 'Compute Dual Texture Mask Projective Bind Group Layout',
        entries: [
          ...this.bindGroupLayoutEntries(),
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform' },
          },
          {
            binding: 6,
            visibility: GPUShaderStage.COMPUTE,
            sampler: { type: 'filtering' },
          },
        ],
      });
    }
    return this.projectiveBindGroupLayout;
  }

  private getOrCreateProjectivePipeline(): GPUComputePipeline {
    if (!this.projectivePipeline) {
      this.projectivePipeline = this.device.createComputePipeline({
        label: 'Compute Dual Texture Mask Skysphere Projective Pipeline',
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [this.getOrCreateProjectiveBindGroupLayout()],
        }),
        compute: {
          module: this.device.createShaderModule({
            label: 'Compute Dual Texture Mask Skysphere Projective Shader',
            code: computeSkysphereShaderCode,
          }),
          entryPoint: 'main',
        },
      });
    }
    return this.projectivePipeline;
  }

  updateCanvasSize(width: number, height: number): void {
    this.canvasWidth = width;
    this.canvasHeight = height;
    this.cachedBindGroups.clear();
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    const grown = ensureComputeUniformBufferSlots({
      device: this.device,
      label: 'Compute Dual Texture Mask Uniforms',
      stride: this.uniformStride,
      currentSlots: this.uniformSlots,
      requiredSlots,
      currentBuffer: this.uniformBuffer,
    });
    if (!grown) return;
    this.uniformBuffer = grown.buffer;
    this.uniformSlots = grown.slots;
    this.uniformScratch = grown.scratch;
    this.uniformScratchView = grown.scratchView;
    this.cachedBindGroups.clear();
  }

  private writeUniformData(
    view: DataView,
    byteOffset: number,
    bbox: BoundingBox,
    dabCount: number,
    texOriginX: number = 0,
    texOriginY: number = 0
  ): void {
    view.setUint32(byteOffset + 0, bbox.x, true);
    view.setUint32(byteOffset + 4, bbox.y, true);
    view.setUint32(byteOffset + 8, bbox.width, true);
    view.setUint32(byteOffset + 12, bbox.height, true);
    view.setUint32(byteOffset + 16, this.canvasWidth, true);
    view.setUint32(byteOffset + 20, this.canvasHeight, true);
    view.setUint32(byteOffset + 24, dabCount, true);
    view.setUint32(byteOffset + 28, 0, true);
    view.setUint32(byteOffset + 32, texOriginX >>> 0, true);
    view.setUint32(byteOffset + 36, texOriginY >>> 0, true);
    view.setUint32(byteOffset + 40, 0, true);
    view.setUint32(byteOffset + 44, 0, true);
  }

  dispatchSparseTiles(
    encoder: GPUCommandEncoder,
    brushTexture: GPUTexture,
    dabs: TextureDabInstanceData[],
    resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) return false;

    const bbox = computeTextureDabsPreciseBbox(dabs, this.canvasWidth, this.canvasHeight, 4, 1);
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const items = resolveTiles(bbox);
    if (items.length === 0) return true;
    this.ensureUniformSlotCapacity(items.length);

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 1);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeDualTextureMask sparse dab upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      this.writeUniformData(
        this.uniformScratchView,
        i * this.uniformStride,
        item.bbox,
        dabs.length,
        item.texOriginX,
        item.texOriginY
      );
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeDualTextureMask sparse uniform upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateBindGroup(
        item.inputTexture,
        item.outputTexture,
        brushTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({ label: 'Compute Dual Texture Mask Sparse Pass' });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, bindGroup, [i * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
      pass.end();
      encodeCopySparseWorkTileBack(encoder, item);
    }
    return true;
  }

  dispatchProjectiveSparseTiles(
    encoder: GPUCommandEncoder,
    brushTexture: GPUTexture,
    dabs: TextureDabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext,
    resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) return false;

    const context = normalizeSkysphereProjectionContext(
      projectionContext,
      this.canvasWidth,
      this.canvasHeight
    );
    const bbox = computeSkysphereProjectiveTextureBoundingBox(
      dabs,
      context,
      this.canvasWidth,
      this.canvasHeight,
      context.documentWidth > 0 ? this.canvasWidth / context.documentWidth : 1
    );
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const items = resolveTiles(bbox);
    if (items.length === 0) return true;
    this.ensureUniformSlotCapacity(items.length);

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 1);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeDualTextureMask projective sparse dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeDualTextureMask projective sparse uniform upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      this.writeUniformData(
        this.uniformScratchView,
        i * this.uniformStride,
        item.bbox,
        dabs.length,
        item.texOriginX,
        item.texOriginY
      );
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeDualTextureMask projective sparse tile uniform upload',
    });

    const pipeline = this.getOrCreateProjectivePipeline();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateProjectiveBindGroup(
        item.inputTexture,
        item.outputTexture,
        brushTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({
        label: 'Compute Dual Texture Mask Skysphere Projective Sparse Pass',
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup, [i * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
      pass.end();
      encodeCopySparseWorkTileBack(encoder, item);
    }
    return true;
  }

  dispatch(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUTexture,
    dabs: TextureDabInstanceData[]
  ): boolean {
    if (dabs.length === 0) return true;

    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeDualTextureMaskPipeline] Too many dabs for single dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const bbox = computeTextureDabsPreciseBbox(dabs, this.canvasWidth, this.canvasHeight, 4, 1);
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;

    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeDualTextureMaskPipeline] Too many tiles for fixed uniform buffer', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 1);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeDualTextureMask dab upload',
    });

    for (let t = 0; t < tiles.length; t += 1) {
      this.writeUniformData(
        this.uniformScratchView,
        t * this.uniformStride,
        tiles[t]!,
        dabs.length
      );
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeDualTextureMask uniform upload',
    });

    const bindGroup = this.getOrCreateBindGroup(inputTexture, outputTexture, brushTexture);
    const pass = encoder.beginComputePass({ label: 'Compute Dual Texture Mask Pass' });
    pass.setPipeline(this.pipeline);

    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  dispatchProjective(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUTexture,
    dabs: TextureDabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeDualTextureMaskPipeline] Too many dabs for projective dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const context = normalizeSkysphereProjectionContext(
      projectionContext,
      this.canvasWidth,
      this.canvasHeight
    );
    const bbox = computeSkysphereProjectiveTextureBoundingBox(
      dabs,
      context,
      this.canvasWidth,
      this.canvasHeight,
      context.documentWidth > 0 ? this.canvasWidth / context.documentWidth : 1
    );
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;
    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeDualTextureMaskPipeline] Too many tiles for projective dispatch', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 1);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeDualTextureMask projective dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeDualTextureMask projective uniform upload',
    });

    for (let t = 0; t < tiles.length; t += 1) {
      this.writeUniformData(
        this.uniformScratchView,
        t * this.uniformStride,
        tiles[t]!,
        dabs.length
      );
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeDualTextureMask projective tile uniform upload',
    });

    const bindGroup = this.getOrCreateProjectiveBindGroup(
      inputTexture,
      outputTexture,
      brushTexture
    );
    const pass = encoder.beginComputePass({
      label: 'Compute Dual Texture Mask Skysphere Projective Pass',
    });
    pass.setPipeline(this.getOrCreateProjectivePipeline());

    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  private getOrCreateBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUTexture,
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `${inputTexture.label || 'input'}_${outputTexture.label || 'output'}_${brushTexture.label || 'brush'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Dual Texture Mask BindGroup (${key})`,
        layout: this.bindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer, offset: 0, size: this.uniformStride },
          },
          {
            binding: 1,
            resource: { buffer: this.dabBuffer, offset: 0, size: this.dabStride },
          },
          { binding: 2, resource: inputView ?? inputTexture.createView() },
          { binding: 3, resource: outputView ?? outputTexture.createView() },
          { binding: 4, resource: brushTexture.createView() },
          { binding: 5, resource: this.brushSampler },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  private getOrCreateProjectiveBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUTexture,
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `projective_${inputTexture.label || 'input'}_${outputTexture.label || 'output'}_${brushTexture.label || 'brush'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Dual Texture Mask Projective BindGroup (${key})`,
        layout: this.getOrCreateProjectiveBindGroupLayout(),
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer, offset: 0, size: this.uniformStride },
          },
          {
            binding: 1,
            resource: { buffer: this.dabBuffer, offset: 0, size: this.dabStride },
          },
          { binding: 2, resource: inputView ?? inputTexture.createView() },
          { binding: 3, resource: outputView ?? outputTexture.createView() },
          { binding: 4, resource: brushTexture.createView() },
          { binding: 5, resource: { buffer: this.projectionUniformBuffer } },
          { binding: 6, resource: this.brushSampler },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  destroy(): void {
    this.uniformBuffer.destroy();
    this.dabBuffer.destroy();
    this.projectionUniformBuffer.destroy();
    this.cachedBindGroups.clear();
  }
}
