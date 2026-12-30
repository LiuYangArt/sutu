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
  shouldLogBrushUploadDebug,
  writeBrushComputeUniformData,
} from './computeBrushUniforms';
import { buildComputeDispatchChunks, ComputeDabTileBinningContext } from './computeDabTileBinning';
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
    if (dabs.length === 0) return true;

    const usePattern =
      patternTexture !== null && patternSettings !== null && patternSettings.patternId !== null;
    const activePatternTexture = usePattern ? patternTexture! : this.dummyPatternTexture;
    const activeNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;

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
    if (bbox.width <= 0 || bbox.height <= 0) {
      return true;
    }

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;

    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeTextureBrushPipeline] Too many tiles for fixed uniform buffer', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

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

    const binning = this.tileBinningEnabled
      ? this.tileBinning.prepareForTextureDabs(bbox, dabs, 0)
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

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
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
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeTextureBrush uniform upload',
    });

    const bindGroup = this.getOrCreateBindGroup(
      inputTexture,
      outputTexture,
      brushTexture,
      activePatternTexture,
      activeNoiseTexture
    );
    const pass = encoder.beginComputePass({ label: 'Compute Texture Brush Pass' });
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
    if (dabs.length === 0) return true;
    if (dabs.length > COMPUTE_BRUSH_MAX_DABS_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeTextureBrushPipeline] Too many dabs for projective dispatch', {
          dabs: dabs.length,
          max: COMPUTE_BRUSH_MAX_DABS_PER_BATCH,
        });
      }
      return false;
    }

    const usePattern =
      patternTexture !== null && patternSettings !== null && patternSettings.patternId !== null;
    const activePatternTexture = usePattern ? patternTexture! : this.dummyPatternTexture;
    const activeNoiseTexture = noiseTexture ?? this.dummyNoiseTexture;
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
        console.warn('[ComputeTextureBrushPipeline] Too many tiles for projective dispatch', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    packTextureDabDataInto(dabs, this.dabScratchView, 0, 0);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.dabBuffer,
      dstOffset: 0,
      src: this.dabScratch,
      srcOffset: 0,
      size: dabs.length * TEXTURE_DAB_DATA_SIZE,
      label: 'ComputeTextureBrush projective dab upload',
    });

    writeSkysphereProjectionUniformData(this.projectionUniformScratchView, 0, context);
    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.projectionUniformBuffer,
      dstOffset: 0,
      src: this.projectionUniformScratch,
      srcOffset: 0,
      size: SKYSPHERE_PROJECTION_UNIFORM_BYTES,
      label: 'ComputeTextureBrush projective uniform upload',
    });

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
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
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeTextureBrush projective tile uniform upload',
    });

    const bindGroup = this.getOrCreateProjectiveBindGroup(
      inputTexture,
      outputTexture,
      brushTexture,
      activePatternTexture,
      activeNoiseTexture
    );
    const pass = encoder.beginComputePass({
      label: 'Compute Texture Brush Skysphere Projective Pass',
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

    const tiles = buildComputeDispatchChunks(bbox);
    if (tiles.length === 0) return true;
    if (tiles.length > COMPUTE_BRUSH_MAX_TILES_PER_BATCH) {
      if (shouldLogBrushUploadDebug()) {
        console.warn('[ComputeTextureBrushPipeline] Too many tiles for stroke-level pattern pass', {
          tiles: tiles.length,
          max: COMPUTE_BRUSH_MAX_TILES_PER_BATCH,
          bbox,
        });
      }
      return false;
    }

    for (let t = 0; t < tiles.length; t += 1) {
      writeBrushComputeUniformData(this.uniformScratchView, t * this.uniformStride, {
        bbox: tiles[t]!,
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
      });
    }

    safeWriteBuffer({
      device: this.device,
      dstBuffer: this.uniformBuffer,
      dstOffset: 0,
      src: this.uniformScratch,
      srcOffset: 0,
      size: tiles.length * this.uniformStride,
      label: 'ComputeTextureBrush stroke-level pattern uniforms',
    });

    const bindGroup = this.getOrCreateBindGroup(
      inputTexture,
      outputTexture,
      brushTexture,
      patternTexture,
      this.dummyNoiseTexture
    );
    const pass = encoder.beginComputePass({
      label: 'Compute Texture Brush Stroke-Level Pattern Pass',
    });
    pass.setPipeline(this.pipeline);

    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      pass.setBindGroup(0, bindGroup, [t * this.uniformStride, 0]);
      pass.dispatchWorkgroups(Math.ceil(tile.width / 8), Math.ceil(tile.height / 8));
    }

    pass.end();
    return true;
  }

  private getOrCreateProjectiveBindGroup(
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    brushTexture: GPUBrushTexture,
    patternTexture: GPUTexture,
    noiseTexture: GPUTexture
  ): GPUBindGroup {
    const key = `projective_${inputTexture.label || 'inp'}_${outputTexture.label || 'out'}_${brushTexture.texture.label || 'brush'}_${patternTexture.label || 'none'}_${noiseTexture.label || 'noise'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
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
          { binding: 2, resource: inputTexture.createView() },
          { binding: 3, resource: outputTexture.createView() },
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
    noiseTexture: GPUTexture
  ): GPUBindGroup {
    const key = `${inputTexture.label || 'inp'}_${outputTexture.label || 'out'}_${brushTexture.texture.label || 'brush'}_${patternTexture.label || 'none'}_${noiseTexture.label || 'noise'}`;
    let bindGroup = this.cachedBindGroups.get(key);
    if (!bindGroup) {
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
          { binding: 2, resource: inputTexture.createView() },
          { binding: 3, resource: outputTexture.createView() },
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
