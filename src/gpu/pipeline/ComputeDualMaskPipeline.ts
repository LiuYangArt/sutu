/**
 * ComputeDualMaskPipeline - GPU compute pipeline for secondary brush mask accumulation
 */

import type { DabInstanceData, BoundingBox } from '../types';
import { calculateEffectiveRadius } from '../types';
import { erfLUT } from '@/utils/maskCache';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import {
  computeSkysphereProjectiveBoundingBox,
  normalizeSkysphereProjectionContext,
  SKYSPHERE_PROJECTION_UNIFORM_BYTES,
  writeSkysphereProjectionUniformData,
} from '../skysphereProjectiveBounds';
import {
  encodeCopySparseWorkTileBack,
  ensureComputeUniformBufferSlots,
  type SparseTileComputeDispatchItem,
} from './computeBrushUniforms';

import computeShaderCode from '../shaders/computeDualMask.wgsl?raw';
import computeSkysphereShaderCode from '../shaders/computeDualMaskSkysphere.wgsl?raw';

const MAX_PIXELS_PER_BATCH = 2_000_000; // ~1400x1400 area
const MAX_DABS_PER_BATCH = 128;
const DAB_DATA_SIZE = 48;
const DAB_DATA_FLOATS = 12;

const UNIFORM_BUFFER_SIZE = 48;

// Keep a fixed-capacity uniform buffer to avoid unbounded growth on pathological inputs.
const MAX_TILES_PER_BATCH = 256;

function alignTo(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function shouldLogUploadDebug(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { __gpuBrushUploadDebug?: boolean }).__gpuBrushUploadDebug);
}

export class ComputeDualMaskPipeline {
  private device: GPUDevice;
  private pipeline!: GPUComputePipeline;
  private projectivePipeline: GPUComputePipeline | null = null;
  private bindGroupLayout!: GPUBindGroupLayout;
  private projectiveBindGroupLayout: GPUBindGroupLayout | null = null;
  private uniformBuffer: GPUBuffer;
  private dabBuffer: GPUBuffer;
  private gaussianBuffer: GPUBuffer;
  private projectionUniformBuffer: GPUBuffer;
  private projectionUniformScratch: ArrayBuffer;
  private projectionUniformScratchView: DataView;
  private uniformStride: number;
  private uniformSlots: number = MAX_TILES_PER_BATCH;
  private dabStride: number;

  // CPU-side scratch buffers (fixed size)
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
      label: 'Compute Dual Mask Uniforms',
      size: this.uniformStride * MAX_TILES_PER_BATCH,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformScratch = new ArrayBuffer(this.uniformStride * MAX_TILES_PER_BATCH);
    this.uniformScratchView = new DataView(this.uniformScratch);

    this.dabStride = alignTo(
      MAX_DABS_PER_BATCH * DAB_DATA_SIZE,
      device.limits.minStorageBufferOffsetAlignment
    );
    this.dabBuffer = device.createBuffer({
      label: 'Compute Dual Mask Dabs',
      size: this.dabStride,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.dabScratch = new ArrayBuffer(this.dabStride);
    this.dabScratchView = new Float32Array(this.dabScratch);

    this.gaussianBuffer = device.createBuffer({
      label: 'Compute Dual Mask Gaussian LUT',
      size: erfLUT.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.gaussianBuffer, 0, erfLUT.buffer);
    this.projectionUniformBuffer = device.createBuffer({
      label: 'Compute Dual Mask Skysphere Projection Uniforms',
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.projectionUniformScratch = new ArrayBuffer(SKYSPHERE_PROJECTION_UNIFORM_BYTES);
    this.projectionUniformScratchView = new DataView(this.projectionUniformScratch);

    this.initPipeline();
  }

  private initPipeline(): void {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: 'Compute Dual Mask Bind Group Layout',
      entries: [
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
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    });

    this.pipeline = this.device.createComputePipeline({
      label: 'Compute Dual Mask Pipeline',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      compute: {
        module: this.device.createShaderModule({
          label: 'Compute Dual Mask Shader',
          code: computeShaderCode,
        }),
        entryPoint: 'main',
      },
    });
  }

  private getOrCreateProjectiveBindGroupLayout(): GPUBindGroupLayout {
    if (!this.projectiveBindGroupLayout) {
      this.projectiveBindGroupLayout = this.device.createBindGroupLayout({
        label: 'Compute Dual Mask Projective Bind Group Layout',
        entries: [
          ...this.bindGroupLayoutEntries(),
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform' },
          },
        ],
      });
    }
    return this.projectiveBindGroupLayout;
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
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ];
  }

  private getOrCreateProjectivePipeline(): GPUComputePipeline {
    if (!this.projectivePipeline) {
      this.projectivePipeline = this.device.createComputePipeline({
        label: 'Compute Dual Mask Skysphere Projective Pipeline',
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [this.getOrCreateProjectiveBindGroupLayout()],
        }),
        compute: {
          module: this.device.createShaderModule({
            label: 'Compute Dual Mask Skysphere Projective Shader',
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

  private buildTiles(bbox: BoundingBox): BoundingBox[] {
    const bboxPixels = bbox.width * bbox.height;
    if (bboxPixels <= MAX_PIXELS_PER_BATCH) {
      return [bbox];
    }

    const tileSize = Math.max(1, Math.floor(Math.sqrt(MAX_PIXELS_PER_BATCH)));
    const tiles: BoundingBox[] = [];
    const maxX = bbox.x + bbox.width;
    const maxY = bbox.y + bbox.height;

    for (let y = bbox.y; y < maxY; y += tileSize) {
      const height = Math.min(tileSize, maxY - y);
      for (let x = bbox.x; x < maxX; x += tileSize) {
        const width = Math.min(tileSize, maxX - x);
        if (width > 0 && height > 0) {
          tiles.push({ x, y, width, height });
        }
      }
    }

    return tiles;
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    const grown = ensureComputeUniformBufferSlots({
      device: this.device,
      label: 'Compute Dual Mask Uniforms',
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
    dabs: DabInstanceData[],
    resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > MAX_DABS_PER_BATCH) return false;

    const bbox = this.computePreciseBoundingBox(dabs);
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const items = resolveTiles(bbox);
    if (items.length === 0) return true;
    this.ensureUniformSlotCapacity(items.length);

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeDualMask sparse dab upload',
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
      label: 'ComputeDualMask sparse uniform upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateBindGroup(
        item.inputTexture,
        item.outputTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({ label: 'Compute Dual Mask Sparse Pass' });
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
    dabs: DabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext,
    resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[]
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > MAX_DABS_PER_BATCH) return false;

    const context = normalizeSkysphereProjectionContext(
      projectionContext,
      this.canvasWidth,
      this.canvasHeight
    );
    const bbox = computeSkysphereProjectiveBoundingBox(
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

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeDualMask projective sparse dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeDualMask projective sparse uniform upload',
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
      label: 'ComputeDualMask projective sparse tile uniform upload',
    });

    const pipeline = this.getOrCreateProjectivePipeline();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateProjectiveBindGroup(
        item.inputTexture,
        item.outputTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({
        label: 'Compute Dual Mask Skysphere Projective Sparse Pass',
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
    dabs: DabInstanceData[]
  ): boolean {
    if (dabs.length === 0) return true;

    // This pipeline is designed to process a single batch (<= 128 dabs).
    // Callers should flush/segment to avoid exceeding MAX_DABS_PER_BATCH.
    if (dabs.length > MAX_DABS_PER_BATCH) {
      if (shouldLogUploadDebug()) {
        console.warn('[ComputeDualMaskPipeline] Too many dabs for single dispatch', {
          dabs: dabs.length,
          max: MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const bbox = this.computePreciseBoundingBox(dabs);
    if (bbox.width <= 0 || bbox.height <= 0) {
      return true;
    }

    const tiles = this.buildTiles(bbox);
    if (tiles.length === 0) {
      return true;
    }

    if (tiles.length > MAX_TILES_PER_BATCH) {
      if (shouldLogUploadDebug()) {
        console.warn('[ComputeDualMaskPipeline] Too many tiles for fixed uniform buffer', {
          tiles: tiles.length,
          max: MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeDualMask dab upload',
    });

    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t]!;
      this.writeUniformData(this.uniformScratchView, t * this.uniformStride, tile, dabs.length);
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeDualMask uniform upload',
    });

    const bindGroup = this.getOrCreateBindGroup(inputTexture, outputTexture);
    const pass = encoder.beginComputePass({ label: 'Compute Dual Mask Pass' });
    pass.setPipeline(this.pipeline);

    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t]!;
      const uniformOffset = t * this.uniformStride;
      pass.setBindGroup(0, bindGroup, [uniformOffset, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  dispatchProjective(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    dabs: DabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > MAX_DABS_PER_BATCH) {
      if (shouldLogUploadDebug()) {
        console.warn('[ComputeDualMaskPipeline] Too many dabs for projective dispatch', {
          dabs: dabs.length,
          max: MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const context = normalizeSkysphereProjectionContext(
      projectionContext,
      this.canvasWidth,
      this.canvasHeight
    );
    const bbox = computeSkysphereProjectiveBoundingBox(
      dabs,
      context,
      this.canvasWidth,
      this.canvasHeight,
      context.documentWidth > 0 ? this.canvasWidth / context.documentWidth : 1
    );
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const tiles = this.buildTiles(bbox);
    if (tiles.length === 0) return true;
    if (tiles.length > MAX_TILES_PER_BATCH) {
      if (shouldLogUploadDebug()) {
        console.warn('[ComputeDualMaskPipeline] Too many tiles for projective dispatch', {
          tiles: tiles.length,
          max: MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    this.packDabDataInto(dabs, this.dabScratchView, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * DAB_DATA_SIZE,
      label: 'ComputeDualMask projective dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeDualMask projective uniform upload',
    });

    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t]!;
      this.writeUniformData(this.uniformScratchView, t * this.uniformStride, tile, dabs.length);
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeDualMask projective tile uniform upload',
    });

    const bindGroup = this.getOrCreateProjectiveBindGroup(inputTexture, outputTexture);
    const pass = encoder.beginComputePass({ label: 'Compute Dual Mask Skysphere Projective Pass' });
    pass.setPipeline(this.getOrCreateProjectivePipeline());

    for (let t = 0; t < tiles.length; t++) {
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
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `${inputTexture.label || 'input'}_${outputTexture.label || 'output'}`;

    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Dual Mask BindGroup (${key})`,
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
          { binding: 4, resource: { buffer: this.gaussianBuffer } },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }

    return bindGroup;
  }

  private getOrCreateProjectiveBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `projective_${inputTexture.label || 'input'}_${outputTexture.label || 'output'}`;

    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Dual Mask Projective BindGroup (${key})`,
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
          { binding: 4, resource: { buffer: this.gaussianBuffer } },
          { binding: 5, resource: { buffer: this.projectionUniformBuffer } },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }

    return bindGroup;
  }

  private packDabDataInto(dabs: DabInstanceData[], target: Float32Array, startIndex: number): void {
    for (let i = 0; i < dabs.length; i++) {
      const dab = dabs[i]!;
      const offset = startIndex + i * DAB_DATA_FLOATS;
      target[offset + 0] = dab.x;
      target[offset + 1] = dab.y;
      target[offset + 2] = dab.size;
      target[offset + 3] = dab.hardness;
      target[offset + 4] = dab.r;
      target[offset + 5] = dab.g;
      target[offset + 6] = dab.b;
      target[offset + 7] = dab.dabOpacity;
      target[offset + 8] = dab.flow;
      target[offset + 9] = dab.roundness;
      target[offset + 10] = dab.angleCos;
      target[offset + 11] = dab.angleSin;
    }
  }

  private computePreciseBoundingBox(dabs: DabInstanceData[]): BoundingBox {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const dab of dabs) {
      const effectiveRadius = calculateEffectiveRadius(dab.size, dab.hardness);
      minX = Math.min(minX, dab.x - effectiveRadius);
      minY = Math.min(minY, dab.y - effectiveRadius);
      maxX = Math.max(maxX, dab.x + effectiveRadius);
      maxY = Math.max(maxY, dab.y + effectiveRadius);
    }

    const margin = 4;
    const x = Math.max(0, Math.floor(minX) - margin);
    const y = Math.max(0, Math.floor(minY) - margin);
    const right = Math.min(this.canvasWidth, Math.ceil(maxX) + margin);
    const bottom = Math.min(this.canvasHeight, Math.ceil(maxY) + margin);

    return {
      x,
      y,
      width: Math.max(0, right - x),
      height: Math.max(0, bottom - y),
    };
  }

  destroy(): void {
    this.uniformBuffer.destroy();
    this.dabBuffer.destroy();
    this.gaussianBuffer.destroy();
    this.projectionUniformBuffer.destroy();
    this.cachedBindGroups.clear();
  }
}
