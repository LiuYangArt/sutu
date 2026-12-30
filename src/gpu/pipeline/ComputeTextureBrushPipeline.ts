/**
 * ComputeTextureBrushPipeline - WebGPU Compute Pipeline for Batched Texture Brush Rendering
 *
 * - CPU-precomputed per-dab trig, half-dimensions, reciprocals, and effective radius (64B struct)
 * - Hardware mipmapped textureSampleLevel with anti-anisotropic LOD protection
 * - 128x128 tile-based dab culling for large planar batches (> 256x256 px, > 8 dabs)
 * - Preserves full-batch shared loading for skysphere projective passes
 */

import type { TextureDabInstanceData, BoundingBox, GPUPatternSettings } from '../types';
import type { GPUBrushTexture } from '../resources/TextureAtlas';
import type { SkysphereStrokeProjectionContext } from '@/types/skysphere';
import { safeWriteBuffer } from '../utils/safeGpuUpload';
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
  COMPUTE_BRUSH_UNIFORM_BUFFER_SIZE,
  createDefaultBrushLinearSampler,
  createSolidTexture1x1,
  encodeCopySparseWorkTileBack,
  ensureComputeUniformBufferSlots,
  shouldLogBrushUploadDebug,
  writeBrushComputeUniformData,
  type SparseTileComputeDispatchItem,
} from './computeBrushUniforms';
import {
  buildComputeDispatchChunks,
  ComputeDabTileBinningContext,
  type PreparedTileBinning,
} from './computeDabTileBinning';
import {
  computeTextureDabsPreciseBbox,
  packTextureDabDataInto,
  TEXTURE_DAB_DATA_SIZE,
} from './textureDabPacker';

import computeShaderCode from '../shaders/computeTextureBrush.wgsl?raw';
import computeSkysphereShaderCode from '../shaders/computeTextureBrushSkysphere.wgsl?raw';

export class ComputeTextureBrushPipeline {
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
  private tileBinning: ComputeDabTileBinningContext;
  private tileBinningEnabled: boolean = true;
  private defaultBrushSampler: GPUSampler;
  private dummyPatternTexture: GPUTexture;
  private dummyNoiseTexture: GPUTexture;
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
      COMPUTE_BRUSH_UNIFORM_BUFFER_SIZE,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.uniformBuffer = device.createBuffer({
      label: 'Compute Texture Brush Uniforms',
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
      label: 'Compute Texture Brush Dabs',
      size: this.dabStride,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.dabScratch = new ArrayBuffer(this.dabStride);
    this.dabScratchView = new Float32Array(this.dabScratch);

    this.projectionUniformBuffer = device.createBuffer({
      label: 'Compute Texture Brush Skysphere Projection Uniforms',
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.projectionUniformScratch = new ArrayBuffer(SKYSPHERE_PROJECTION_UNIFORM_BYTES);
    this.projectionUniformScratchView = new DataView(this.projectionUniformScratch);

    this.tileBinning = new ComputeDabTileBinningContext(device, 'Compute Texture Brush');
    this.defaultBrushSampler = createDefaultBrushLinearSampler(
      device,
      'Compute Texture Brush Fallback Sampler'
    );

    this.dummyPatternTexture = createSolidTexture1x1(
      device,
      'Dummy Pattern Texture',
      [255, 255, 255, 255]
    );
    this.dummyNoiseTexture = createSolidTexture1x1(
      device,
      'Dummy Noise Texture',
      [128, 128, 128, 255]
    );

    this.initPipeline();
  }

  private initPipeline(): void {
    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: 'Compute Texture Brush Bind Group Layout',
      entries: [
        ...this.createBaseBindGroupLayoutEntries(),
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 8,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage' },
        },
      ],
    });

    this.pipeline = this.device.createComputePipeline({
      label: 'Compute Texture Brush Pipeline',
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [this.bindGroupLayout],
      }),
      compute: {
        module: this.device.createShaderModule({
          label: 'Compute Texture Brush Shader',
          code: computeShaderCode,
        }),
        entryPoint: 'main',
      },
    });
  }

  private createBaseBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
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
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float' },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float' },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float' },
      },
    ];
  }

  private getOrCreateProjectiveBindGroupLayout(): GPUBindGroupLayout {
    if (!this.projectiveBindGroupLayout) {
      this.projectiveBindGroupLayout = this.device.createBindGroupLayout({
        label: 'Compute Texture Brush Projective Bind Group Layout',
        entries: [
          ...this.createBaseBindGroupLayoutEntries(),
          {
            binding: 7,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform' },
          },
          {
            binding: 8,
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
        label: 'Compute Texture Brush Skysphere Projective Pipeline',
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [this.getOrCreateProjectiveBindGroupLayout()],
        }),
        compute: {
          module: this.device.createShaderModule({
            label: 'Compute Texture Brush Skysphere Projective Shader',
            code: computeSkysphereShaderCode,
          }),
          entryPoint: 'main',
        },
      });
    }
    return this.projectivePipeline;
  }

  setTileBinningEnabled(enabled: boolean): void {
    this.tileBinningEnabled = enabled;
  }

  updateCanvasSize(width: number, height: number): void {
    this.canvasWidth = width;
    this.canvasHeight = height;
    this.cachedBindGroups.clear();
  }

  private ensureUniformSlotCapacity(requiredSlots: number): void {
    const grown = ensureComputeUniformBufferSlots({
      device: this.device,
      label: 'Compute Texture Brush Uniforms',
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

  dispatchSparseTiles(
    encoder: GPUCommandEncoder,
    brushTexture: GPUBrushTexture,
    dabs: TextureDabInstanceData[],
    resolveTiles: (
      batchBbox: BoundingBox,
      binning: PreparedTileBinning
    ) => readonly SparseTileComputeDispatchItem[],
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0,
    alignBinOriginToTileGrid: boolean = true
  ): boolean {
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeTextureBrushPipeline] Too many dabs for single dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const bbox = computeTextureDabsPreciseBbox(dabs, this.canvasWidth, this.canvasHeight, 4, 0);
    if (bbox.width <= 0 || bbox.height <= 0) return true;

    const binning = this.tileBinningEnabled
      ? this.tileBinning.prepareForTextureDabs(bbox, dabs, 0, alignBinOriginToTileGrid)
      : {
          enabled: false,
          binOriginX: bbox.x,
          binOriginY: bbox.y,
          gridCols: 1,
          gridRows: 1,
          buffersRecreated: false,
        };
    if (binning.buffersRecreated) {
      this.cachedBindGroups.clear();
    }

    const items = resolveTiles(bbox, binning);
    if (items.length === 0) return true;

    this.ensureUniformSlotCapacity(items.length);
    const usePattern =
      patternTexture !== null && patternSettings !== null && patternSettings.patternId !== null;
    const activePatternTexture = usePattern ? patternTexture! : this.dummyPatternTexture;
    const activeNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeTextureBrush dab upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      writeBrushComputeUniformData(this.uniformScratchView, i * this.uniformStride, {
        bbox: item.bbox,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: dabs.length,
        hasPattern: usePattern,
        patternTexture,
        patternSettings,
        noiseEnabled,
        noiseStrength,
        noiseScale,
        noiseSizeJitter,
        noiseDensityJitter,
        binOriginX: binning.binOriginX,
        binOriginY: binning.binOriginY,
        binGridCols: binning.gridCols,
        binningEnabled: binning.enabled,
        texOriginX: item.texOriginX,
        texOriginY: item.texOriginY,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeTextureBrush uniform upload',
    });

    this.encodeSparseItemsPass(
      encoder,
      this.pipeline,
      'Compute Texture Brush Pass',
      items,
      (item) =>
        this.getOrCreateBindGroup(
          item.inputTexture,
          item.outputTexture,
          brushTexture,
          activePatternTexture,
          activeNoiseTexture,
          item.inputView,
          item.outputView
        )
    );
    return true;
  }

  private encodeSparseItemsPass(
    encoder: GPUCommandEncoder,
    pipeline: GPUComputePipeline,
    label: string,
    items: readonly SparseTileComputeDispatchItem[],
    getBindGroup: (item: SparseTileComputeDispatchItem) => GPUBindGroup
  ): void {
    const anyCopyBack = items.some((item) => item.copyBackToInput);
    if (!anyCopyBack) {
      const pass = encoder.beginComputePass({ label });
      pass.setPipeline(pipeline);
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        pass.setBindGroup(0, getBindGroup(item), [i * this.uniformStride, 0]);
        pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
      }
      pass.end();
      return;
    }

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const pass = encoder.beginComputePass({ label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, getBindGroup(item), [i * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
      pass.end();
      encodeCopySparseWorkTileBack(encoder, item);
    }
  }

  dispatchProjectiveSparseTiles(
    encoder: GPUCommandEncoder,
    brushTexture: GPUBrushTexture,
    dabs: TextureDabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext,
    resolveTiles: (batchBbox: BoundingBox) => readonly SparseTileComputeDispatchItem[],
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0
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
    const usePattern =
      patternTexture !== null && patternSettings !== null && patternSettings.patternId !== null;
    const activePatternTexture = usePattern ? patternTexture! : this.dummyPatternTexture;
    const activeNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeTextureBrush projective sparse dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeTextureBrush projective sparse uniform upload',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      writeBrushComputeUniformData(this.uniformScratchView, i * this.uniformStride, {
        bbox: item.bbox,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: dabs.length,
        hasPattern: usePattern,
        patternTexture,
        patternSettings,
        noiseEnabled,
        noiseStrength,
        noiseScale,
        noiseSizeJitter,
        noiseDensityJitter,
        binningEnabled: false,
        texOriginX: item.texOriginX,
        texOriginY: item.texOriginY,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeTextureBrush projective sparse tile uniform upload',
    });

    const pipeline = this.getOrCreateProjectivePipeline();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateProjectiveBindGroup(
        item.inputTexture,
        item.outputTexture,
        brushTexture,
        activePatternTexture,
        activeNoiseTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({
        label: 'Compute Texture Brush Skysphere Projective Sparse Pass',
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup, [i * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(item.bbox.width / 8), Math.ceil(item.bbox.height / 8));
      pass.end();
      encodeCopySparseWorkTileBack(encoder, item);
    }

    return true;
  }

  dispatchStrokeLevelPatternSparseTiles(
    encoder: GPUCommandEncoder,
    items: readonly SparseTileComputeDispatchItem[],
    brushTexture: GPUBrushTexture,
    patternTexture: GPUTexture,
    patternSettings: GPUPatternSettings
  ): boolean {
    if (patternSettings.textureEachTip || items.length === 0) return true;
    this.ensureUniformSlotCapacity(items.length);

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      writeBrushComputeUniformData(this.uniformScratchView, i * this.uniformStride, {
        bbox: item.bbox,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        dabCount: 0,
        hasPattern: true,
        patternTexture,
        patternSettings,
        noiseEnabled: false,
        noiseStrength: 0.0,
        noiseScale: 100,
        noiseSizeJitter: 0,
        noiseDensityJitter: 0,
        binningEnabled: false,
        texOriginX: item.texOriginX,
        texOriginY: item.texOriginY,
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: items.length * this.uniformStride,
      label: 'ComputeTextureBrush sparse stroke-level pattern uniforms',
    });

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const bindGroup = this.getOrCreateBindGroup(
        item.inputTexture,
        item.outputTexture,
        brushTexture,
        patternTexture,
        this.dummyNoiseTexture,
        item.inputView,
        item.outputView
      );
      const pass = encoder.beginComputePass({
        label: 'Compute Texture Brush Stroke-Level Pattern Sparse Pass',
      });
      pass.setPipeline(this.pipeline);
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
    brushTexture: GPUBrushTexture,
    dabs: TextureDabInstanceData[],
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0
  ): boolean {
    return this.dispatchSparseTiles(
      encoder,
      brushTexture,
      dabs,
      (bbox) =>
        buildComputeDispatchChunks(bbox).map((chunk) => ({
          inputTexture,
          outputTexture,
          bbox: chunk,
          texOriginX: 0,
          texOriginY: 0,
        })),
      patternTexture,
      patternSettings,
      noiseTexture,
      noiseEnabled,
      noiseStrength,
      noiseScale,
      noiseSizeJitter,
      noiseDensityJitter,
      false
    );
  }

  dispatchProjective(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUBrushTexture,
    dabs: TextureDabInstanceData[],
    projectionContext: SkysphereStrokeProjectionContext,
    patternTexture: GPUTexture | null = null,
    patternSettings: GPUPatternSettings | null = null,
    noiseTexture: GPUTexture | null = null,
    noiseEnabled: boolean = false,
    noiseStrength: number = 1.0,
    noiseScale: number = 100,
    noiseSizeJitter: number = 0,
    noiseDensityJitter: number = 0
  ): boolean {
    return this.dispatchProjectiveSparseTiles(
      encoder,
      brushTexture,
      dabs,
      projectionContext,
      (bbox) =>
        buildComputeDispatchChunks(bbox).map((chunk) => ({
          inputTexture,
          outputTexture,
          bbox: chunk,
          texOriginX: 0,
          texOriginY: 0,
        })),
      patternTexture,
      patternSettings,
      noiseTexture,
      noiseEnabled,
      noiseStrength,
      noiseScale,
      noiseSizeJitter,
      noiseDensityJitter
    );
  }

  dispatchStrokeLevelPattern(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUBrushTexture,
    patternTexture: GPUTexture,
    patternSettings: GPUPatternSettings,
    bbox: BoundingBox
  ): boolean {
    if (patternSettings.textureEachTip || bbox.width <= 0 || bbox.height <= 0) {
      return true;
    }
    const items: SparseTileComputeDispatchItem[] = buildComputeDispatchChunks(bbox).map(
      (chunk) => ({
        inputTexture,
        outputTexture,
        bbox: chunk,
        texOriginX: 0,
        texOriginY: 0,
      })
    );
    return this.dispatchStrokeLevelPatternSparseTiles(
      encoder,
      items,
      brushTexture,
      patternTexture,
      patternSettings
    );
  }

  private getOrCreateProjectiveBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUBrushTexture,
    patternTexture: GPUTexture,
    noiseTexture: GPUTexture,
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `projective_${inputTexture.label || 'inp'}_${outputTexture.label || 'out'}_${brushTexture.texture.label || 'brush'}_${patternTexture.label || 'none'}_${noiseTexture.label || 'noise'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Texture Brush Projective BindGroup (${key})`,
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
          { binding: 4, resource: brushTexture.view },
          { binding: 5, resource: patternTexture.createView() },
          { binding: 6, resource: noiseTexture.createView() },
          { binding: 7, resource: { buffer: this.projectionUniformBuffer } },
          { binding: 8, resource: brushTexture.sampler ?? this.defaultBrushSampler },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  private getOrCreateBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUBrushTexture,
    patternTexture: GPUTexture,
    noiseTexture: GPUTexture,
    inputView?: GPUTextureView,
    outputView?: GPUTextureView
  ): GPUBindGroup {
    const key = `${inputTexture.label || 'inp'}_${outputTexture.label || 'out'}_${brushTexture.texture.label || 'brush'}_${patternTexture.label || 'none'}_${noiseTexture.label || 'noise'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
      if (this.cachedBindGroups.size >= 512) this.cachedBindGroups.clear();
      bindGroup = this.device.createBindGroup({
        label: `Compute Texture Brush BindGroup (${key})`,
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
          { binding: 4, resource: brushTexture.view },
          { binding: 5, resource: patternTexture.createView() },
          { binding: 6, resource: noiseTexture.createView() },
          { binding: 7, resource: brushTexture.sampler ?? this.defaultBrushSampler },
          { binding: 8, resource: { buffer: this.tileBinning.tileBinDataBuffer } },
        ],
      });
      this.cachedBindGroups.set(key, bindGroup);
    }
    return bindGroup;
  }

  clearCache(): void {
    this.cachedBindGroups.clear();
  }

  destroy(): void {
    this.uniformBuffer.destroy();
    this.dabBuffer.destroy();
    this.projectionUniformBuffer.destroy();
    this.tileBinning.destroy();
    this.dummyPatternTexture.destroy();
    this.dummyNoiseTexture.destroy();
    this.cachedBindGroups.clear();
  }
}
